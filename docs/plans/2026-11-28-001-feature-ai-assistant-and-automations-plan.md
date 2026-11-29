---
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: ce-brainstorm
created_at: 2026-11-28
title: AI Assistant and Agent Automations
topic: ai-assistant-and-automations
type: feature
execution: code
---

# AI Assistant and Agent Automations - Plan

## Goal Capsule

- **Objective:** Make ordi AI-first by taking monotonous manual work off people. Four slices: an assistant you talk to inside ordi that does the work with the same tools you have; automations that start an agent on a schedule or on a workspace event; tools that clients without tool search can load on demand; and evals that measure how models use ordi's tools before and after every change to their text.
- **Product authority:** This plan owns the assistant, automations, the confirmation of irreversible agent actions, the on-demand tool exposure of the MCP endpoint and the eval harness. It reuses, and does not change, agent identity, credentials, connectors, the gateway and the task run loop from plan 2026-09-05-001.
- **Execution profile:** Additive, one PR per implementation unit. The runtime adapters, the worker, the run backend, `agent_run_events`, the SSE broadcaster, the outbox and Inbox are reused, not rebuilt. Claude Code is the runtime that executes in this slice; the server-side confirmation design keeps Codex possible without rework.
- **Stop conditions:** Stop before an agent can complete a destructive or out-of-workspace action through ordi's tools without a person confirming it, before a run token can do more than the person or agent it stands for, before an automation can trigger itself, and before arbitrary HTML from a model is rendered in the app.
- **Open blockers:** None. KD3 and KD5 were confirmed by the product owner on 2026-11-28.
- **As built:** U1-U5 are merged (ORD-43 to ORD-47); U6 and U7 are ORD-48 and ORD-49; U8 is ORD-50. Three things changed on the way and are written into this plan: `update_task` waits for approval only when it rewrites a task's title or text (ORD-47), `upsert_task` only when it would overwrite what a person wrote, and approval is a guardrail against an agent's mistakes, not a sandbox (ORD-72).
- **Tail ownership:** The implementation workflow owns tests, simplification, code review and local commits; it pushes and opens PRs only when asked.

---

## Product Contract

### Summary

A person opens the assistant from anywhere in ordi (shortcut or command palette) and writes what they want: "move every overdue task in CONTENT to next cycle", "log 2h on ORD-42 for yesterday", "draft quotes for the three deals in Proposal". The assistant knows which page they are on, acts through the ordi MCP tools with that person's own rights, and shows what it read and changed. Anything irreversible – sending an invoice, deleting a status, replacing a page body – arrives as a card the person approves or declines; the approval runs the action as them.

An automation is a saved instruction plus a trigger: a schedule ("every Monday 09:00") or a workspace event ("an invoice becomes overdue", "a lead is created"). When it fires, an agent run starts with the instruction and the event, works under the run-as identity's rights, and leaves its report and any proposals in its owner's Inbox.

Underneath, the MCP endpoint can serve a small core of tools plus `tool_search` and `tool_call` to clients that cannot defer tools themselves, and an `evals/` package runs real models against ordi's real tool catalog so a change to a tool description is measured, not guessed.

### Problem Frame

ordi is already reachable by agents: about a hundred MCP tools, agent employees that take tasks, external and personal agents connected over OAuth, `ask_for_input` and an Inbox. Every one of those paths starts outside the product or from a task. A person who wants a dozen small edits done still clicks through them, or opens Claude Code on their laptop and points it at ordi. Recurring chores – the Monday pipeline review, chasing overdue invoices, qualifying a new lead – have no place to live at all. And nothing measures whether a model picks the right tool: tool descriptions are tuned by feel after a bad run.

T3 Code (MIT, studied for this plan) is built around exactly these loops for coding agents: a chat that drives an agent, requests that pause for a person, scheduled and webhook-triggered tasks, a deferred tool surface for large catalogs and paid evals tied to the live tool text. This plan takes those ideas, not that code: T3 Code is built on Effect v4 and ordi is not.

### Key Decisions

- **KD1. The assistant is an agent run, not a second AI stack** (session-settled: chosen over calling a model API directly from the API process: the runtime adapters, credentials including subscriptions, the worker isolation, the event log and the live view already exist; a conversation becomes one more subject a run can belong to). Governs R12-R16, R21.
- **KD2. The assistant draws on the workspace credential, like every agent ordi runs** (settled by the existing decision "Credentials belong to the workspace, and a subscription is not a second-class one" in `docs/architecture-decisions.md`: one primary and an optional fallback, connected in Settings → Agents by a holder of `agents.manage`, the card saying whose plan it is). No per-person credentials. Because the plan being spent is a person's, the spend must be visible and bounded: usage per person and an optional monthly limit per person. Governs R23, R25.
- **KD3. The assistant is a client of one of the two modes ordi already has** (session-settled: user-approved on 2026-11-28 – **as you**). Since PR #185 a connected client works either *as you* (everything your role allows, written as you) or *as your agent* (the personal agent from PR #181: its own name, `PERSONAL_AGENT_PERMISSIONS ∩ yours`, member at most, tasks and the knowledge base only, never finance, people, settings or secrets). The assistant does not invent a third mode. It uses **as you**, because the point is to take routine work off people across CRM, finance and time, which the personal agent cannot reach; the turn's token is an "as you" token whose client label is "ordi assistant", recorded where `comments.via` and the activity log already record a client. Rejected alternative: **as your agent**, which keeps the existing rule that an agent writes under its own name and asks instead of writing as you, at the cost of CRM and finance. Irreversible tools wait for confirmation (KD4). Governs R17-R20.
- **KD4. Confirmation lives in the MCP endpoint, not in the harness** (session-settled: chosen over Claude Code's `canUseTool` callback: an endpoint rule works for every runtime, cannot be skipped by the model and needs no process kept open while a person decides). For tokens that carry a confirm policy, a call to a tool whose `MCP_TOOLS` kind is `destructive` (which already covers sending anything out of ordi, such as `send_invoice`) writes a proposal and returns "proposed, waiting for <person>" instead of executing. Approving executes the call as the approver, with the approver's rights. Two tools wait only for some calls: `update_task` when the call rewrites the task's title or text, so moving a task to another status, cycle, date or label runs at once (ORD-47), and `upsert_task` when it would overwrite what a person wrote rather than re-run the agent's own untouched content. Approval is a guardrail against an agent's mistakes, not a sandbox (ORD-72): it holds for calls through ordi's MCP server, and a run token under the policy is refused on the REST API outside it, but an agent with a shell in a shared worker container can reach what that container holds, and connector tools are not covered. Governs R1-R8.
- **KD5. Confirmation also applies to the existing task agents** (session-settled: user-approved on 2026-11-28): a new profile setting "Ask before irreversible actions", on by default for every agent ordi runs, so a coding agent cannot send an invoice or delete a status without someone saying yes. Admins can turn it off per agent. Governs R9.
- **KD6. Automations run as an identity that already exists** (session-settled: chosen over a new "automation" principal): either "me" (a personal automation, through the assistant, with the owner's rights) or a team agent (with that agent's role and project memberships, created by holders of `agents.manage`). Governs R33-R36.
- **KD7. Runs started by an automation or the assistant never trigger an automation** (session-settled: chosen over loop detection by depth counting): events carry their origin, and the dispatcher skips every event whose origin is a run. Governs R44.
- **KD8. On-demand tools are opt-in per connection** (session-settled: Claude Code and claude.ai already defer tools on the client and rely on per-tool annotations, which `tool_call` hides; Codex, Cursor and others list every schema up front). The endpoint stays stateless, so the proxy form (`tool_search` + `tool_call`) is the only form offered. Governs R50-R55.
- **KD9. No model-written HTML in the app** (session-settled: chosen over an `html_preview` equivalent: rendering model HTML in a signed-in app is an XSS surface). The assistant answers in Markdown with record links rendered as chips; charts are deferred. Governs R27.

### Actors

- **Person (any member with `assistant.use`):** talks to the assistant, approves or declines its proposals, owns personal automations.
- **Agents manager (`agents.manage`):** switches the assistant on for the workspace credential, creates team automations, sets confirmation per agent.
- **Team agent:** an existing agent user; the run-as identity of a team automation.
- **Agent worker:** claims assistant turns and automation runs the same way it claims task runs.
- **Dispatcher:** the outbox consumer and schedule ticker that turn triggers into runs.

### Requirements

**Proposals (confirming irreversible actions)**

- R1. `agent_proposals` stores a proposed tool call: run, subject (task, conversation or automation), tool name, arguments (scrubbed of known secrets), a human summary, status (`pending`, `approved`, `declined`, `expired`, `failed`), who it waits on, who decided and when, and the result or error.
- R2. A run token carries `confirm_policy` (`none` or `irreversible`). Under `irreversible`, the MCP endpoint does not execute a tool whose `MCP_TOOLS` kind is `destructive` (for `update_task` only a call that sets `title` or `text`; for `upsert_task` only an update that would overwrite a person's content, as KD4 says); it stores a proposal and returns `{ proposed: true, proposalId, waitingOn, message }` telling the agent not to retry and to tell the person what it proposed.
- R3. The summary shown to the person comes from the tool's `MCP_TOOLS` title plus the resolved names of the records in its arguments ("Send invoice INV-0042 to Acme"), never raw ids only.
- R4. Approving re-runs the stored call through the same MCP catalog with a short-lived token of the approver. The approver's own permissions and project access apply; a call the approver may not make fails with the normal `forbidden` and the proposal is `failed`.
- R5. Declining records the decision and an optional reason. For a conversation the outcome is posted back as the next turn ("Approved: ... → result" or "Declined: reason"), so the assistant continues from it.
- R6. Pending proposals appear in the Inbox of the person they wait on, with a count, and inline in the conversation or the task's run block. A proposal expires after 7 days.
- R7. Approving an already decided or expired proposal is a conflict; two approvers racing produce one execution (row lock on the proposal).
- R8. Every proposal, decision and execution writes `activity_log` with the agent, the deciding person and the tool.
- R9. Agent profiles gain `confirm_irreversible` (default `true`, backfilled `true`); task-run tokens carry the policy it selects (KD5).

**Runs beyond tasks**

- R10. `agent_runs` gains `subject` (`task`, `conversation`, `automation`), nullable `task_id`, and `conversation_id` and `automation_id`; a check constraint holds exactly one subject id. Existing rows are `task`.
- R11. At most one active run per conversation; a message sent while a turn runs is queued and becomes the next turn.
- R12. For conversation and automation runs the worker prepares no repository: the working directory is a per-subject scratch directory, the harness state dir is keyed by subject so the session resumes, and nothing is pushed.
- R13. Conversation and automation runs get no built-in file, shell or web tools: the allowlist is the ordi MCP server and the run's allowed connectors only.
- R14. Automation runs end with the structured report (`status`, `summary`, `question`); conversation turns end with free text.
- R15. Usage and cost are recorded per run as today, and summed per conversation, per automation and per person for the month.
- R16. A standalone worker picks a conversation turn up within a second: the claim endpoint supports a long poll, and the in-process worker is woken directly.

**Assistant**

- R17. A new permission `assistant.use` joins the catalogue and is backfilled into every preset human role; an admin removes it from a role to switch the assistant off for it.
- R18. Each turn mints an `api_tokens` row in the mode KD3 selects (an "as you" token), named "ordi assistant", with `purpose = 'assistant'`, `confirm_policy = 'irreversible'`, a 15-minute expiry, and revokes it at turn end.
- R19. Requests made with an assistant token record the client the way connected clients are already recorded (`clientLabel`, `comments.via`), extended to "as you" tokens and the activity log, so a change reads "<person> via ordi assistant". A person is not notified about their own assistant's changes, as the personal agent's routine work already does not notify its owner.
- R20. The assistant reaches only what the person reaches at that moment; access is evaluated per request as for any token.
- R21. A conversation stores its runtime session id; each turn resumes it. Conversations have a title generated by the cheapest model after the first exchange, can be renamed and archived, and are private to their owner.
- R22. The turn prompt includes the page the person is on (entity type, id and its display name) when they opened the assistant from a record, plus the person's name, locale, timezone and today's date.
- R23. Credential resolution per turn is the existing chain: the workspace primary, then the fallback, then the env fallback. Without one, the panel says that a holder of `agents.manage` connects Claude in Settings → Agents.
- R24. The assistant's settings live on the existing Settings → Agents page, next to the credential whose plan it spends; nothing is added to the credential model.
- R25. Settings → Agents gains an "Assistant" card: on or off, a monthly limit per person (cost for API keys, turns for subscriptions), and this month's usage by person.
- R26. The panel opens from a shortcut, from the command palette ("Ask the assistant") and from a button on record pages; it lists conversations, streams the answer, collapses tool activity into readable lines ("Read 3 tasks in CONTENT", "Updated ORD-42"), shows proposal cards with Approve and Decline, and has Stop.
- R27. Answers render as Markdown; links to ordi records render as chips with the record's name; no HTML from the model is rendered (KD9).
- R28. Everything is in English and Ukrainian, like the rest of the app.

**Automations**

- R29. `agent_automations` stores name, owner, run-as (`me` or a team agent id), instruction, trigger, enabled flag, limits (`max_turns`, `max_run_minutes`, `max_runs_per_hour`), notify policy (`always` or `needs_attention`), `next_run_at`, and last run status.
- R30. Schedule triggers: `once` (at a time), `interval` (every N minutes, at least 15) and `weekly` (days of week and a time in a timezone; daily is every day). A run missed while ordi was down runs once on catch-up, not once per missed slot.
- R31. Event triggers: an event type from `EVENT_TYPES` plus optional filters on project, and on simple payload fields the event type declares filterable (deal stage, invoice company). `lead.created` joins the catalogue so a new lead can trigger.
- R32. The instruction may reference the event with `{{event.type}}`, `{{event.aggregateId}}` and the event type's declared fields; unknown placeholders are refused when the automation is saved.
- R33. Personal automations (`run as me`) need `assistant.use` and run as a conversation-less assistant turn with the owner's rights and `confirm_policy = 'irreversible'`.
- R34. Team automations need `agents.manage`, run as the chosen agent with its role and project memberships, and follow that agent's `confirm_irreversible`.
- R35. An event triggers an automation only when the run-as identity may see the event's subject, using the same scoping the SSE broadcaster applies (project scope, permission scope, involved users). Private projects stay private.
- R36. When the owner leaves, their personal automations stop; a team automation whose agent is disabled stops and its card says why.
- R37. Each run leaves an Inbox item for the owner with the report summary (or only on `needs_input`/`blocked`/proposals under `needs_attention`), linking to the run's live log.
- R38. Runs that exceed `max_runs_per_hour` are skipped and counted; the automation card shows skipped runs, so a noisy trigger is visible instead of expensive.
- R39. The automation page shows triggers in words ("Every Monday at 09:00, Kyiv time"), run history with status, duration and cost, and a "Run now" button.
- R40. Creating, editing, enabling, disabling and deleting automations writes `activity_log`.

**Loop and spend safety**

- R41. Every event row records its origin (`null`, or the run id when it was written by a request made with a run token).
- R42. Defaults are conservative: 30 turns and 10 minutes per automation run, 10 runs per hour.
- R43. The monthly per-person limit (R25) and the agent's `max_budget_usd` stop new turns once reached, with a message saying which limit.
- R44. The dispatcher skips every event whose origin is an assistant or automation run (KD7).

**Evals**

- R45. A new private workspace package `evals/` (`@ordi/evals`) runs paid models against ordi's real MCP catalog: it imports `buildServer` from `@ordi/mcp`, connects to it in memory, and serves the requests with a fake workspace of fixtures. Tool descriptions and schemas are never copied into the eval.
- R46. The first eval, `mcp-tool-use`, gives a model a request and grades the tool calls it makes: required calls and arguments, forbidden calls, and the order where it matters.
- R47. Every case names its source (a PR, an issue or a run that went wrong), is added before the fix and fails on the old text. Control cases cover ordinary work, so a fix that overcorrects is caught.
- R48. Each case runs several samples; a case fails when half or more fail; a run is compared with a baseline on the same model, not with an absolute score. `--out`, `--model`, `--case` and `--baseline` flags; results and a summary with cost go to a gitignored `runs/` directory.
- R49. CI typechecks the package and runs the graders' unit tests; it never calls a paid model. API keys come from a gitignored root `.env`.

**On-demand tools**

- R50. The MCP endpoint accepts a connection option for on-demand tools (`?tools=on-demand` on the URL, kept by the OAuth flow); without it, nothing changes.
- R51. In on-demand mode `tools/list` returns the core tools (an entry flag `core: true` in `MCP_TOOLS`) plus `tool_search` and `tool_call`.
- R52. `tool_search(query)` returns up to 10 matching tools with their schemas within a byte budget, falling back to names and descriptions when a schema does not fit.
- R53. `tool_call(name, arguments)` validates the arguments against the tool's own schema and runs the same handler; access, scrubbing and proposals (R2) apply exactly as for a direct call.
- R54. Profile → Connections offers the option for clients that do not defer tools, with a sentence saying which clients do (Claude Code, claude.ai) and should not use it.
- R55. Before the default list of core tools is fixed, the eval compares both modes on Codex and Claude, measuring success and tokens.

### Key Flows

```mermaid
flowchart TB
  P[Person writes in the panel] --> T[conversation turn queued]
  T --> W[worker claims turn]
  W --> R[runtime resumes session with ordi MCP, assistant token]
  R --> M{tool kind}
  M -->|read / write| X[executes as person via ordi assistant]
  M -->|destructive| Pr[proposal stored, agent told to wait]
  X --> A[answer streams to panel]
  Pr --> C[card in panel and Inbox]
  C -->|approve| E[executes as approver]
  C -->|decline| D[declined with reason]
  E --> N[outcome becomes next turn]
  D --> N
  N --> W
```

```mermaid
flowchart LR
  S[schedule ticker: next_run_at due] --> Q[automation run queued]
  Ev[outbox event] --> F{origin is a run? filters match? run-as may see it? under hourly cap?}
  F -->|yes| Q
  F -->|no| Skip[skipped, counted]
  Q --> W[worker]
  W --> Rep[report]
  Rep --> I[Inbox item for owner]
  W --> Pr[proposals to owner]
```

### Acceptance Examples

- **AE1 — Bulk chore:** Given a person on the CONTENT board with four overdue tasks, when they ask "move overdue tasks to the next cycle", then the assistant lists the four by name, moves them, and the activity log shows each change as the person via ordi assistant.
- **AE2 — Page context:** Given a person on task ORD-42, when they ask "log 2 hours here for yesterday", then a time entry for yesterday is created on ORD-42 without the person naming the task.
- **AE3 — Proposal:** Given an assistant asked to send invoice INV-0042, when it calls `send_invoice`, then nothing is sent, the panel shows "Send invoice INV-0042 to Acme" with Approve and Decline, and the Inbox count rises by one; when the person approves, the invoice is sent by them and the assistant confirms in the next message.
- **AE4 — No escalation:** Given a team automation whose agent proposes `send_invoice`, when an agents manager without `finance.send` approves it, then the call fails with `forbidden`, the proposal is `failed`, and no email goes to the client. (`record_payment` is a plain write and runs at once, so it cannot show this.)
- **AE5 — Reach:** Given a Member without finance permissions, when they ask the assistant for receivables aging, then the tool call fails with `forbidden` and the assistant says the person has no access, without showing any figure.
- **AE6 — Weekly review:** Given a personal automation "Every Monday 09:00 Kyiv: summarize my open deals and what is due this week", when Monday 09:00 passes, then one run starts, and the owner's Inbox has the summary linking to the run.
- **AE7 — Event trigger:** Given a team automation on `invoice.overdue` with the instruction "draft a polite reminder for {{event.aggregateId}} as a note on the company", when an invoice becomes overdue, then one run starts and leaves the note; when the agent tries `send_invoice`, a proposal waits on the owner.
- **AE8 — Private project:** Given a team automation on `task.created` whose agent is not a member of a private project, when a task is created there, then no run starts.
- **AE9 — No loop:** Given an automation on `task.created` whose instruction creates a task, when it runs, then the task it creates does not start another run.
- **AE10 — Noisy trigger:** Given an automation on `task.updated` with the default cap, when 50 tasks are bulk-edited, then 10 runs start, 40 are counted as skipped, and the card shows it.
- **AE11 — Visible spend:** Given a workspace on the owner's subscription with a limit of 200 turns per person, when a person reaches it, then their next message is refused with the limit named, and the Assistant card shows their usage next to everyone else's.
- **AE12 — On-demand tools:** Given Codex connected with on-demand tools, when it is asked to create a milestone, then it calls `tool_search`, then `tool_call` with `create_milestone`, and the milestone exists.
- **AE13 — Eval catches a regression:** Given the case "agent guesses a project id instead of calling list_projects", when the eval runs against a description that drops "the way to obtain projectId", then the case fails against the baseline.

### Success Criteria

- A person can do a multi-record chore in one message that used to take a minute of clicking per record.
- No agent – assistant, automation or task agent with confirmation on – completes an irreversible action through ordi's tools without a person's approval, and approval never grants more than the approver has. This catches an agent's mistakes; it does not contain an agent that sets out to get around it (ORD-72).
- An admin can see what the assistant and automations cost, per person and per automation, this month.
- Every change to a tool description or agent instruction can be measured against a baseline before it merges.

### Scope Boundaries

**Deferred for later**

- Charts, tables as images and any model-written HTML in the panel.
- Voice input, the assistant on the public intake or client portal, and a mobile push channel for proposals.
- Webhook triggers from outside ordi (an inbound URL per automation).
- Editing a proposal's arguments before approving it (decline and say what to change instead).
- Codex as the assistant's runtime (the server-side confirmation already supports it; the turn loop and streaming need a second adapter path).
- Confirmation for external and personal agents connected over OAuth (the token field exists; offering it in Connections is a later change).
- Automations that hand work between agents, wait for signals or run multi-step workflows.

**Outside this product's identity**

- A general chatbot that answers questions unrelated to the workspace.
- Agents that act in ordi with more reach than a named person or agent has.

### Dependencies / Assumptions

- The Claude Agent SDK keeps resuming a session by id across processes, and the harness state directory on the `agent_work` volume is shared by every worker container (already required for task follow-ups).
- MCP clients that support tool search do not need the on-demand mode; this is checked per client in R55, not assumed for all.
- One worker pool serves task runs, conversation turns and automation runs; a busy pool delays chat, so conversation turns are claimed before task runs (R16).

### Sources / Research

- T3 Code (github.com/pingdotgg/t3code, MIT), studied on 2026-11-28: runtime requests with `responseCapability` live / message / not_resumable (`packages/contracts/src/orchestrationV2.ts`), deferred tool exposure (`apps/server/src/mcp/McpToolExposure.ts`), scheduled tasks with interval, once and webhook triggers and prompt templates (`packages/contracts/src/scheduledTask.ts`), and the eval rules (`evals/README.md`). Ideas only; no code is copied.
- ordi: plan 2026-09-05-001 (agent employees), `packages/shared/src/mcp-tools.ts` (tool kinds), `apps/api/src/domains/core/mcp.routes.ts` (stateless endpoint), `apps/api/src/domains/agents/runtime/*` (adapters), `apps/api/src/workers/agent-runs.ts` (worker), `apps/api/src/core/events.ts` (outbox and SSE scoping), `apps/api/src/core/access.ts` (personal agent reach).

---

## Planning Contract

### Key Technical Decisions

- KTD1. Generalise `agent_runs` with a `subject` column and nullable `task_id` rather than adding parallel run tables; `RunBundle` gains `subject` and the worker branches only in workspace preparation and finalisation. The existing partial unique index on `(task_id, agent_user_id)` keeps working because it only covers rows with a task. Governs R10-R14.
- KTD2. Proposals are enforced in `mcp.routes.ts`, where the token is already resolved: the route reads `purpose` and `confirm_policy` from the token row and hands `buildServer` a policy; `annotateTools` already wraps every registration with its `MCP_TOOLS` entry, so the same wrapper swaps the handler for "store proposal" under the policy. One place, every tool, every runtime. Governs R1-R9, R53.
- KTD3. Executing an approved proposal calls the tool through an in-memory MCP client on `buildServer` with a 5-minute token of the approver, so the approval path is the tool path and not a second implementation. Governs R4.
- KTD4. `api_tokens` gains `purpose` (`personal`, `assistant`, `automation`, `run`) and `confirm_policy`; `Actor.clientLabel`, which today is set only for personal agents, is set for every token that names a client. An `AsyncLocalStorage` set by the auth middleware carries the run id of the token, and `publishEvent` writes it to a new `events.origin_run_id`, so no call site changes. Governs R19, R41, R44.
- KTD5. The schedule ticker is a one-minute job beside the existing scheduled jobs that claims due automations with `FOR UPDATE SKIP LOCKED`, inserts a run and advances `next_run_at` in the same transaction. Event triggers are a seventh outbox consumer, `automations`, so they inherit retry and dedupe; the dedupe key is (automation, event id). Governs R30-R31, R38.
- KTD6. Event visibility reuses the SSE broadcaster's scoping: the scoping fields an event's broadcast uses are computed by one shared function, and the consumer asks it whether the run-as identity would hear the event. Governs R35.
- KTD7. Filterable payload fields and template placeholders are declared per event type in `packages/shared/src/events.ts` as data, so the form, the validator and the dispatcher read one table. Governs R31-R32.
- KTD8. The assistant's stream reuses `agent_run_events` and SSE scoped to the conversation's owner (`userScope`); conversation messages are rows written at turn end, so the list view does not replay event logs. Governs R21, R26.
- KTD9. Turn latency: the in-process worker is woken through the broadcaster when a turn is queued; the standalone worker long-polls `/api/v1/agent-worker/claim?wait=25`; conversation turns sort before task runs in the claim query. Governs R16.
- KTD10. On-demand mode is served by the same stateless endpoint: `tool_search` scores names and descriptions from the registered tools (no embedding store), and `tool_call` dispatches into the registered handler, so access and proposals stay in one path. Governs R50-R53.
- KTD11. `evals/` is a pnpm workspace package outside `apps/` and `packages/`, excluded from `turbo` test and build pipelines except its typecheck and grader tests; the first eval uses the Anthropic Messages API with tool use and `@modelcontextprotocol/sdk`'s in-memory transport. Governs R45-R49.

### High-Level Technical Design

```mermaid
flowchart LR
  Panel[web: assistant panel] -->|POST /assistant/conversations/:id/messages| API
  AutoUI[web: automations] --> API
  API -->|run subject=conversation| Runs[(agent_runs)]
  Ticker[schedule ticker] -->|subject=automation| Runs
  Outbox[(events + origin_run_id)] --> AC[automations consumer] -->|subject=automation| Runs
  Runs --> Worker[agent worker]
  Worker --> RT[runtime adapter]
  RT --> MCP[/api/v1/mcp, token purpose + confirm_policy]
  MCP -->|read/write| Services[domain services]
  MCP -->|irreversible| Prop[(agent_proposals)]
  Prop --> Inbox[Inbox + panel cards]
  Inbox -->|approve| Exec[in-memory MCP client as approver] --> Services
```

### State and Compatibility Rules

- Existing `agent_runs` rows become `subject = 'task'`; every query that reads runs by task keeps its filter and gains nothing else.
- Existing agent profiles get `confirm_irreversible = true` (KD5); existing external and personal tokens get `confirm_policy = 'none'`, so connected clients behave as before.
- `MCP_TOOLS` gains optional `core`; the test that matches entries to registrations also checks that core tools exist.
- `events.origin_run_id` is nullable; old events are `null` and trigger nothing new, because automations only see events after they are created.

### System-Wide Impact

- **Database:** `agent_runs` columns and check constraint; new `agent_proposals`, `assistant_conversations`, `assistant_messages`, `agent_automations`, `agent_automation_skips` (counted per hour); `api_tokens.purpose`, `api_tokens.confirm_policy`, `api_tokens.run_id`; `agent_profiles.confirm_irreversible`; `events.origin_run_id`. Forward migrations only.
- **API:** new `assistant` and `automations` domains, proposals routes, the MCP policy wrapper, `tool_search` / `tool_call`, the automations consumer and ticker, long-poll claim, `lead.created`.
- **Worker:** subject-aware preparation and finalisation, the reduced tool allowlist for non-task subjects.
- **Web:** assistant panel and shortcut, command palette entry, record-page button, proposal cards in Inbox and the task run block, Settings → Agents Assistant card, the on-demand option in Profile → Connections, an Automations page.
- **Shared:** permission `assistant.use`, event field declarations, schemas for conversations, proposals and automations.
- **Docs:** PRD addendum, an architecture decision for KD4 and KD7, `docs/features.md`, `docs/deployment.md` (worker sizing for chat).

### Risks and Mitigations

- **An agent that sets out to get around approval:** out of scope here. Approval catches mistakes made through ordi's tools; task agents have a shell, and concurrent runs in one `agent-worker` container share an OS user, so one run can read another's token. Separate users per run are ORD-72; `docs/deployment.md` says this plainly.
- **A run token with a person's full rights inside the worker container:** no shell, file or web tools for conversation and automation runs (R13), the token sits in the MCP headers rather than the environment, it lives 15 minutes and is revoked at turn end.
- **Spend from chat and noisy triggers:** per-person monthly limit, hourly caps with visible skips, conservative defaults, usage on the Assistant card and each automation.
- **Confirmation fatigue:** only `destructive` tools are proposed (`openWorld` alone, such as `upload_attachment` fetching a public URL, is not), and of `update_task` and `upsert_task` only the calls that overwrite what people wrote; the `MCP_TOOLS` kinds were set per tool in PR #177 and are reviewed once more in U4.
- **Chat latency over a worker queue:** wake-up plus long poll plus claim priority (KTD9); measured in U5 with a target of the first streamed token within 4 seconds of sending on a warm worker.
- **Clients losing per-tool hints in on-demand mode:** opt-in only, with a sentence about which clients must not use it (R54).
- **Eval cost and flakiness:** paid runs only by hand, several samples per case, baselines on the same model, only the touched cases until they pass.

### Sequencing

U1 and U2 are independent and small, so they go first and give U4-U7 a way to measure prompt and tool text. U3 is a refactor with no visible change. U4 gives value on its own (task agents) and is the base for U5 and U6. U5 before U6 because personal automations are assistant turns. U7 adds event triggers after scheduled automations have run in production.

---

## Implementation Units

### U1. Evals for MCP tool use

- **PR title:** `test: Evals measure how models use ordi's MCP tools`
- **Requirements:** R45-R49.
- **Files:** `evals/package.json`, `evals/README.md`, `evals/mcp-tool-use/{run.ts,grade.ts,grade.test.ts,fixtures.ts,cases/*.ts}`, `pnpm-workspace.yaml`, `turbo.json`, `.gitignore`.
- **Approach:** In-memory MCP client on `buildServer` with an `OrdiClient` whose `get/post/patch` answer from a fixture workspace (three projects, a private one, users, tasks, a company with an overdue invoice). The runner gives the model the listed tools, loops tool calls through the client, records calls, and grades them. Seed cases from fixed MCP bugs in the git history (ids by lookup, multi-line text, entity decoding, knowledge-base page lookup) plus controls.
- **Test scenarios:** Grader unit tests for required, forbidden and ordered calls; a dry run with a scripted fake model in CI.
- **Verification:** `pnpm --filter @ordi/evals typecheck && pnpm --filter @ordi/evals test`; one paid run by hand recorded in the PR.

### U2. Tools on demand for clients without tool search

- **PR title:** `feat: Clients without tool search can load ordi's tools on demand`
- **Requirements:** R50-R55.
- **Dependencies:** U1 for the comparison.
- **Files:** `packages/shared/src/mcp-tools.ts`, `packages/mcp/src/{server.ts,annotations.ts,on-demand.ts,on-demand.test.ts}`, `apps/api/src/domains/core/mcp.routes.ts`, OAuth resource handling, `apps/web/src/components/settings/*` (Connections), `evals/mcp-tool-use` arm flag.
- **Approach:** First measure the size of the full `tools/list` and record it in the PR. Mark core tools, add the two proxy tools, keep the mode in the connection URL through OAuth.
- **Test scenarios:** Listed tools in both modes; `tool_call` refuses invalid arguments with the tool's own validation message; `tool_call` on a forbidden tool returns the same error as the direct call; every `MCP_TOOLS` entry is still reachable.
- **Verification:** `pnpm --filter @ordi/mcp test`, API MCP tests, an eval comparison of both modes on two models in the PR.

### U3. Runs that belong to a conversation or an automation

- **PR title:** `refactor: Agent runs can belong to a conversation or an automation, not only a task`
- **Requirements:** R10-R16.
- **Files:** `packages/db/src/schema/agents.ts` and migration, `apps/api/src/domains/agents/{run-backend.ts,run-backend-http.ts,run-service.ts,runs.ts,workspace.ts,worker-routes.ts}`, `apps/api/src/workers/agent-runs.ts`, `apps/api/src/domains/agents/runtime/tools.ts`.
- **Approach:** Subject column with backfill; `RunBundle.subject`; workspace preparation skipped for non-task subjects; MCP-only allowlist; harness dir keyed by subject; long-poll claim and claim priority.
- **Test scenarios:** Existing task-run tests unchanged and passing; a conversation run with a fake adapter gets no repository, no built-in tools and resumes its session; claim priority; long poll returns at once when a run is queued.
- **Verification:** `pnpm --filter @ordi/api test -- agents` per the test-DB note in memory (`api-tests-db-port`).

### U4. Proposals for irreversible actions

- **PR title:** `feat: An agent's irreversible action waits for a person to approve it`
- **Requirements:** R1-R9.
- **Dependencies:** U3 (proposal subjects).
- **Files:** schema and migration (`agent_proposals`, token and profile columns), `packages/mcp/src/annotations.ts`, `apps/api/src/domains/core/mcp.routes.ts`, `apps/api/src/domains/agents/proposals.ts` and routes, `apps/web/src/lib/inbox.ts`, Inbox page, `AgentRunsBlock.tsx`, agent profile form, i18n.
- **Approach:** Policy wrapper in `annotateTools`; `update_task` and `upsert_task` propose only the calls that overwrite people's content (`MCP_SOMETIMES_APPROVAL_TOOLS`); summary resolver per tool; approval through an in-memory MCP client as the approver; Inbox source "waiting for your approval"; profile toggle.
- **Test scenarios:** A destructive call under the policy stores a proposal and executes nothing; approval executes once under the approver's rights; a racing second approval conflicts; an approver without the permission gets `failed`; expiry after 7 days; tokens with policy `none` behave as before; private project names never appear in a summary shown to someone who cannot open the project.
- **Verification:** focused API tests, MCP tests, web typecheck and build.

### U5. The assistant

- **PR title:** `feat: An assistant in ordi does the work you ask for, with your access`
- **Requirements:** R17-R28, R43.
- **Dependencies:** U3, U4.
- **Files:** `apps/api/src/domains/assistant/*`, schema and migration (`assistant_conversations`, `assistant_messages`), `packages/shared` permission and schemas, `apps/api/src/core/auth.ts` (client label for "as you" tokens, token purpose), `apps/api/src/core/activity.ts`, notification suppression, `apps/web/src/components/assistant/*`, `Shell.tsx`, `CommandPalette.tsx`, record page headers, Settings → Agents, i18n; `evals/mcp-tool-use/cases/assistant-*.ts`.
- **Approach:** Turn endpoint queues a conversation run with the page context; the turn prompt is built from the person and the context; title generation with the cheap model as `suggestBranchSlug` does; proposals posted back as the next turn; usage limits checked before queuing.
- **Test scenarios:** AE1-AE3, AE5, AE11; a turn while one runs is queued; Stop cancels; archived conversations are hidden; nobody else can read a conversation; "via ordi assistant" in activity and no self-notification.
- **Verification:** focused API tests, web typecheck and build, e2e smoke opening the panel and sending a message against a fake adapter; assistant eval cases on a baseline; latency measured on a warm worker.

### U6. Scheduled automations

- **PR title:** `feat: Automations run an agent on a schedule`
- **Requirements:** R29-R30, R32-R34, R36-R40, R42.
- **Dependencies:** U5 (personal automations are assistant turns).
- **Files:** schema and migration (`agent_automations`, `agent_automation_skips`), `apps/api/src/domains/automations/*`, `apps/api/src/workers/{scheduled.ts,index.ts}`, `apps/web/src/pages/automations/*`, nav, Inbox source, i18n.
- **Approach:** Structured schedules with `next_run_at`; one-minute ticker; personal and team run-as; report to Inbox under the notify policy; "Run now".
- **Test scenarios:** AE6; weekly schedule across a DST change in Europe/Kyiv; catch-up runs once; disabled agent stops a team automation; owner deactivation stops personal ones; permission checks for team automations.
- **Verification:** focused API tests with a frozen clock, web typecheck and build.

### U7. Automations that start on a workspace event

- **PR title:** `feat: Automations can start when something happens in the workspace`
- **Requirements:** R31, R35, R41, R44, R38.
- **Dependencies:** U6.
- **Files:** `packages/shared/src/events.ts` (field declarations, `lead.created`), `apps/api/src/core/events.ts` (`origin_run_id` via AsyncLocalStorage), `apps/api/src/core/auth.ts`, the shared SSE scoping function, `apps/api/src/workers/consumers.ts` (`automations` consumer), `apps/api/src/domains/crm/leads.ts`, automations form.
- **Approach:** Origin through AsyncLocalStorage; visibility through the broadcaster's scoping; filters and placeholders from the declarations; hourly cap with counted skips.
- **Test scenarios:** AE7-AE10; an event from a person triggers, the same event from a run does not; a filter on deal stage; an unknown placeholder is refused on save; dedupe on redelivery.
- **Verification:** focused API tests, consumer retry tests, web typecheck and build.

### U8. Documentation

- **PR title:** `docs: The assistant, automations and approvals in the PRD and deployment guide`
- **Requirements:** all, as documentation.
- **Files:** `docs/prd.md`, `docs/architecture-decisions.md` (KD4, KD7), `docs/features.md`, `docs/deployment.md`, `README.md` features.
- **Approach:** Written alongside each unit where possible; this unit closes gaps.

---

## Verification Contract

- **Focused API:** `pnpm --filter @ordi/api test -- agents assistant automations proposals mcp` run directly with `TEST_DATABASE_URL` (turbo drops it).
- **MCP:** `pnpm --filter @ordi/mcp test`.
- **Evals:** `pnpm --filter @ordi/evals typecheck && pnpm --filter @ordi/evals test`; paid runs by hand with results linked in the PR.
- **Web:** `pnpm --filter @ordi/web typecheck && pnpm --filter @ordi/web build`.
- **Repository gates:** `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm check:query-shapes`, `pnpm check:desktop-safe`.
- **Migration review:** generated SQL is additive, with the `agent_runs` backfill and check constraint reviewed by hand.
- **Behavioral smoke test:** on a seeded workspace with a real credential: do AE1 and AE3 in the panel, create the AE6 automation and press Run now, create the AE7 automation and mark an invoice overdue, and confirm the Inbox shows the report and the proposal.

---

## Definition of Done

- Every R-ID is implemented or explicitly deferred by a scope boundary.
- Every U-ID has an observed verification result.
- Existing task runs, external and personal agents, MCP clients and their tokens behave as before, except that confirmation applies to task agents (KD5).
- No run token can do more than the person or agent it stands for; approvals execute with the approver's rights.
- No automation can trigger itself or another automation.
- The assistant panel, Inbox cards, Settings, Profile and Automations form one coherent English/Ukrainian workflow.
- Simplification and code review are complete and eligible findings are resolved.
