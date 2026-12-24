# Features

A working register of features: what we're planning, what's in flight and
what has already shipped. The details of what shipped are in the
[CHANGELOG](../CHANGELOG.md) and [docs/releases](releases/); here is the
picture at a glance.

How to use it: a new idea → a row in "Backlog". Picked up → move it to
"In flight" with a link to the PR. Merged → delete the row: what each release
shipped is in the [CHANGELOG](../CHANGELOG.md). The "Shipped" list below ends
at v1.43.0.

## Backlog

| Feature | Why | Notes |
|---|---|---|
| Server-side bulk endpoints | Bulk actions currently go out as one request per row from the client; at hundreds of records we need transactionality and a single request | Leads already have a server-side `POST /leads/bulk` (v1.18.0); clients and tasks remain (clients ≤200, tasks within a project) |
| Relation custom field type | Arbitrary links between entities without changing the schema ("task → client" and so on) | Deliberately deferred: values in jsonb have no FK integrity, so key relations (deal → project) live as columns in the schema. Relation is for the long tail |
| Kanban filter by select fields | Pipeline slices by any custom dimension, not just by project | `GET /deals` already handles cf filters on companies – carry the pattern over |
| Won deal → project in one click | Turning a sale into delivery without creating the project by hand | Carry over companyId, the name, the amount as the budget; the deal link stays |
| Report: pipeline by project | How many leads/how much money is in the funnel for each product (Solovei vs services), conversion by line of business | The groundwork is already there: `deals.project_id` + `deal_stages` |
| Several clients per project (m2m) | Joint projects for two customers with split billing | Open question: a rare case that drags a change to the financial model along with it |
| Project updates, round two | Updates are hand-written status posts and it is not obvious what goes there or how they differ from Activity | Draft pre-filled from what happened since the last update, MCP `post_project_update`, a reminder after N days without one, a hint on the block |
| Native file drop on desktop | Dragging files from the OS into tasks/notes | Needs care: `dragDropEnabled` is off for the sake of internal DnD; HTML5 drop via DOM events works anyway |

## In flight

| Feature | PR |
|---|---|
| The Inbox fits a screen: a strip of sections under the header jumps to each; a section folds on its heading (remembered on the device) and shows up to six rows whole, from seven on five with the rest behind "Show N more"; a post in review is one row that opens in place to its whole text at a readable width, is ticked or approved only after it was opened at the version shown, and "Approve selected" stays in the section's header | `feature/inbox-fits-one-screen` |
| Finance you can trust, step 1: an invoice can be marked as sent without an email; only a sent invoice is paid or credited, in its own currency or the one its client pays in (converted at the invoice's rate, with what was received kept), never past its total even by two requests at once; its currency and discount are fixed once sent; credit notes, cancellations and deletions reach the ledger; MCP `mark_invoice_sent`; migration `0074` | `fix/invoice-settlement` |
| Finance you can trust, step 2: an hour keeps the currency its rate was agreed in, so an invoice from time is in that currency and time reports show an amount per currency; editing a draft made from time keeps its hours with it, and removing a line frees them; two requests at once bill an hour once; migration `0075` | `fix/billed-hours` |
| Automations start when a pull request opens, gets new commits or merges, or its checks fail (GitHub and Bitbucket Cloud), filtered by project and repository; ordi keeps a record of each pull request of a bound repository, with the tasks it names; an agent's own push starts nothing; Settings → Integrations says what an existing GitHub App still has to be given for failed checks; migration `0076` (plan 2026-12-24-001, U1) | `feature/automations-start-on-pull-requests` |
| A pull request from a fork starts no automation, unless the automation allows it with "Also start on pull requests from forks"; the automation's card counts the ones it passed over (plan 2026-12-24-001) | `fix/fork-pull-requests-start-no-automations` |
| Solo mode: the setup wizard asks whether you work alone or with a team; alone hides HR, Resourcing, roles, assignees, members and visibility, and points the dashboard at first steps for one person; inviting someone brings the team parts back. An existing workspace of one can switch in Settings → Workspace | `feature/solo-workspace-setup` |
| Finance you can trust, step 3: the dashboard, project and client profit, the client page and dashboard widgets show a total per currency and never add two; drafts do not count and credit notes lower revenue; "Paid" goes by payment date; the finance dashboard has a period picker and its overdue invoices open; an hour's cost keeps the salary's currency and stays out of the activity log; migration `0079` | `fix/finance-totals-per-currency` |
| Finance you can trust, step 4: of several reminders due at once only the latest writes; they state what is still owed, skip deleted invoices and rules whose day passed before the invoice went out, and start over when the due date moves | `fix/invoice-reminders` |
| Finance you can trust, step 5: a recurring invoice keeps its tax rates and the client's payment terms, and with auto-send it is really emailed and reaches the ledger; when it cannot go out it stays a draft and people are told why; migration `0082` | `fix/recurring-invoices` |
| Finance you can trust, step 6: a subscription several periods behind records an expense for each of them, and one switched back on goes on from today | `fix/subscription-catch-up` |
| Finance you can trust, step 7: a client opens only what was sent: a draft invoice or quote has no public page and is not in the client portal; the portal's rows open their documents, and the company page switches the portal, copies its link and replaces it (MCP: `set_client_portal`, `renew_client_portal_link`) | `fix/client-portal` |
| Finance you can trust, step 8: the number format of invoices and quotes is honoured and set in Settings → Finance, with the yearly restart and the next count (MCP: `get_document_numbering`, `set_document_numbering`) | `fix/number-format` |
| Finance you can trust, step 9: the invoice, quote and client page lists show every document, not the newest 50, and `GET /invoices` and `GET /quotes` page through all of them | `fix/finance-lists` |
| Finance you can trust, step 10: `repair-finance.ts` reports, and with `--apply` puts right, what older versions left wrong: invoices, payments and credit notes missing from the ledger, deleted invoices still owed in it, hours billed on no invoice (docs/operations.md) | `fix/finance-repair` |
| An agent reviews a project's pull requests (GitHub and Bitbucket Cloud): it reads the change and the code around it with read-only tools, comments on the lines, says what the change lacks or adds against its task, and on the next commit marks what is fixed; automatic or by hand, within a size limit and a monthly budget; on a public repository the comparison with the task stays in ordi; MCP `get_code_review_settings`, `update_code_review_settings`, `list_pull_requests`, `get_pull_request_review`, `request_pull_request_review`; on a task the pull requests with their reviews, findings and log, in the project's settings the "Code review" section with the month's spending and the latest reviews; migration `0084` (plan 2026-12-24-001, U2) | `feature/agents-review-pull-requests` |
| Finance → Expenses: one form records and corrects an expense with its category, project and client; the list names them, filters by period, category and project and totals each currency; an expense can be deleted, and the ledger follows every change; a subscription's expense keeps its category (MCP: `list_expenses`, `create_expense`, `update_expense`, `delete_expense`, `list_expense_categories`, `create_expense_category`) | `feature/expenses-edit` |
| Finance you can trust, step 11: the finance dashboard shows money in, money out, the difference and what clients owed for each month, one currency at a time, as bars and a table; a month opens its transactions; the dashboard opens on the last 12 months (`GET /finance/months`, MCP: `get_money_by_month`, `get_finance_summary`) | `feature/money-by-month` |
| Bill hours: unbilled hours become a draft invoice from Finance, the client page and the time reports, with the exact lines and total shown first; hours with no rate stay unbilled unless put on at 0; the project settings hold a rate per person and can price hours logged before there was one; Settings → Finance lists client projects with no rate (MCP: `preview_invoice_from_time`, `set_person_rate`, `apply_rate_to_unbilled_time`, `list_projects_without_rate`) | `feature/bill-unbilled-hours` |
| Finance you can trust, step 12: an invoice page can credit, copy, cancel and delete, pause its reminders, and correct or remove a payment (`PATCH /payments/{id}`); an invoice has a project and a category it is booked to; "New invoice" on a client page opens the form with that client; the same over MCP (`create_invoice`, `update_invoice`, `create_credit_note`, `update_payment` and others); migration `0085` | `feature/invoice-corrections` |
| Quotes have their own page: edit, send by email or mark as sent, download the PDF, turn into a draft invoice and delete, with a timeline of who got it and what the client answered. The quote and its invoice link to each other, one quote becomes one invoice, and a sent quote's amounts are fixed (MCP: `list_quotes`, `get_quote`, `update_quote`, `send_quote`, `mark_quote_sent`, `convert_quote_to_invoice`, `delete_quote`) | `feature/quotes-open-send-convert` |
| Recurring invoices have a screen: Finance → Invoices → Recurring lists them with the amount, next date and last invoice; new, edit, pause, resume, delete, and "Make recurring" on an invoice; the form says whom auto-send emails and warns when it cannot (MCP: `list_recurring_invoices`, `create_recurring_invoice`, `update_recurring_invoice`, `delete_recurring_invoice`); migration `0086` | `feature/recurring-invoices-and-reminders-screens` |
| Payment reminders are set in Settings → Finance: rules read as sentences ("3 days before the due date"), each on or off, with a preview of the letter in both languages, and a warning when nobody is reminded or mail is not set up (MCP: `list_reminder_rules`, `preview_payment_reminder`, `set_reminder_rule`, `delete_reminder_rule`) | `feature/reminder-rules-settings` |
| The log of an agent's run names the finance tools it used and keeps neither what they were called with nor what they answered: a project guest who reads the task does not see the amounts, rates and costs of these calls there; logs of earlier runs stay as they are | `fix/finance-run-log` |
| An agent fixes what a review found in its own pull request: the findings and the differences from the task go back to the agent that opened it, as a run on the same task, branch and session, at most twice per pull request; then one comment on the task asks its people to decide; only on the agent's own commit, checked again when the run starts, in the pull request's own repository, never beside a run it already has, and with nobody's project secrets; a person can send a review to its author at any time (`POST /pull-request-reviews/:id/send-to-author`, MCP `send_review_to_author`), which takes no round; a review says what became of it, with the agent's run and a button to send it, on the task and in the project's settings; migration `0092` (plan 2026-12-24-001, U3) | `feature/agent-fixes-review-findings` |
| An agent reads a failed build of a pull request and explains it on the task (GitHub Actions and Bitbucket Pipelines logs; other checks by what they say of themselves): the cause, the lines that show it, a fix, and whether the change is to blame, once per commit and a few minutes after the first failure; when an ordi agent wrote the pull request and has a round left, it gets the failure and fixes it instead; off by default, a switch of its own beside reviews with the same agent, budget and size limit; secrets of the project are taken out of the logs, and nothing is posted to GitHub or Bitbucket; the task shows it on the pull request in one line with the full report behind it, the project's settings list the latest beside the reviews; `GET /projects/:id/pull-request-builds`, `GET /pull-request-builds/:id`, MCP `get_pull_request_build`; migration `0093` (plan 2026-12-24-001, U4) | `feature/agent-explains-failed-build` |
| Payroll in Finance is shown only to people who may see costs: for everyone else it is out of the transactions, balances, expenses, subscriptions, money by month, project budgets and their warnings, activity and receipts, and out of their totals, and each screen says so; what is payroll follows from the ledger account it is booked on | `fix/payroll-hidden-in-finance` |
| "Ask before irreversible actions" for a person's own agent: a switch on its card, off by default; on, sending an invoice or rewriting what a person wrote waits in the owner's Inbox, only the owner decides it, and the agent's tokens work only through ordi's MCP server | `feature/personal-agent-asks-before-irreversible` |
| A person chooses what their own agent may do: Profile → Connections → Your agent lists their permissions with a switch each, so a Claude Code connected as the agent can draft invoices or work deals when its owner allows it; never more than the owner holds, checked on every request; the old fixed set is the default | `feature/personal-agent-chosen-permissions` |
| Time module, round two: entries open in a panel to view, edit and delete; reports have a period, totals and a drill-down by task and person; a task shows the time spent on it against its estimate | `feature/time-entries-open-and-task-time-spent` |
| Project secrets from Doppler: connect a service token, link projects, add secrets by name; values fetched on reveal and run start, never stored (plan 2026-11-05-001, U5) | `feature/project-secrets-doppler` |
| Waiting on: an agent asks one person for input on a task without changing its status (MCP `ask_for_input` / `list_answered`, a badge on the task, a mark and a "waiting on me" filter on the lists; migration `0055`) | `feature/agents-ask-for-input` |
| Inbox ("Вхідні"): questions waiting on you, agent runs that stopped on your work, mentions and leave approvals in one page, with a count on the nav item | `feature/inbox-gathers-what-waits-on-you` |
| The assistant beside every page: one round button at the bottom right (or ⌘J) opens it as a sidebar that narrows the page instead of covering it; resizable, stays open between pages, keeps an unsent message; over the page on a narrow screen, full screen on a phone. The button shows working, a new answer and a waiting approval, and can be hidden per device in Profile. Lists and calendars name themselves and their filters, so "these" means what is on screen. Replaces the button on ten record pages | `feature/assistant-docked-sidebar` |
| The assistant's own icon: ordi's mark, a ring with a dot, in place of the star wherever the assistant or its writing help appears; on the round button the mark itself shows the state (the dot goes round while it works, a lit larger dot for a new answer, a count for approvals), told apart without colour and without motion; "What's new" in the left menu is an ordinary row with a dot, no longer a highlighted star | `feature/assistant-own-icon` |
| Compact left menu: the sidebar collapses to icons, with names and shortcuts as tooltips, counts as small badges and hairlines between the sections; remembered per device. Search, new task, the workspace menu, notifications and the running timer stay in it; hiding it whole and the phone drawer work as before (the control and the shortcuts are in the next row) | `feature/compact-left-menu` |
| One button for the left menu: the button in the tab strip (or `⌘\`) switches it between full width and icons, and its icon and tooltip say which; the "Collapse menu" row at the foot of the menu is gone. Hiding it whole moves to `⌘⇧\` and a right click on the button, and a hidden menu comes back as it was with one click. The two shortcuts changed places | `feature/one-button-collapses-the-left-menu` |
| A project's tasks in one click: the left menu shows pinned projects in the person's own order and the last three they opened, and a click returns to where they left the project, the first time to its tasks. Pin from the project list, the project's header, context menus or over MCP (`pin_project`); pins follow the person across devices. The task count in the project list opens the tasks, and the command palette offers them | `feature/project-tasks-in-one-click` |
| Content planning, U1: brands with their card (language, positioning, audience, tone, bans, number rules, facts with sources), accounts on editable networks and rubrics with target shares; a Content section, Settings → Content networks, MCP `list_brands` / `get_brand` / `update_brand` (an agent's change waited for a person until KD8 was revised); the `content` module; migration `0063` (plan 2026-11-30-001) | `feature/content-planning` |
| Content planning, U2: publications (API) – one item per account with ordered parts, text versions, idea → draft → in review → approved → published plus paused; approval and return with a correction only by a person signed in to ordi (never a token or an agent), single or bulk against the version seen; an approved snapshot with a SHA-256 hash that marking published must match; text warnings (character limit, banned symbols and words) shared with the web; comments with mentions; a guest of the brand's project sees publications from review on, with the comments made since the first submit and no text versions or trail; a change to an account's handle or network withdraws the approvals on it; events `content.submitted/approved/returned/published`; migration `0064` (plan 2026-11-30-001) | `feature/content-publications-approval` |
| Content planning, U3: the web Content section – a Plan tab with month and week calendars coloured by brand and a day-by-day list with every part's full text; filters by brand, network, account, status, rubric, assignee and type, kept in the URL and in saved views (`content_item`); publications without a date in a tray; drag to another day keeps the time of day, an hour in the week view sets it, and moving an approved one asks first because it goes back to draft; a publication's card in a side panel (`/content?item=`) with a parts editor, a character counter per part and the brand's checks live as you type, status actions against the version shown (409 put in words and reloaded), the approved snapshot with a copy button per part, version history with a diff, comments with mentions and the trail; an In review section in Inbox with bulk approval that reports what changed meanwhile (plan 2026-11-30-001) | `feature/content-calendar-and-review` |
| Anonymous usage statistics: once a day each install sends counts only (active people, DAU/WAU/MAU, changes per module, agent and MCP use, enabled modules, version) to PostHog; on by default, off in Settings → Workspace or with `ORDI_TELEMETRY=off` / `DO_NOT_TRACK=1`, with a preview of the exact event (`docs/telemetry.md`); migration `0066` | `feature/anonymous-usage-telemetry` |
| Content planning, U4: MCP tools for publications – `list_content`, `get_content` (the approved snapshot and its hash, which a publisher posts exactly), `create_content`, `update_content`, `upsert_content` (by a key per brand: a re-run files no twins and refuses a person's edit without force), `submit_for_review`, `mark_published` (refused for a stale hash: do not publish), `duplicate_content`; no tool approves or returns; the text-check warnings come back from every write; under "Ask before irreversible actions" a rewrite of text the agent did not write, a change to an approved publication or a forced upsert waits for a person; their calls stay out of the run log; the upsert fingerprint, migration `0065`; the migration runbook (`docs/content-plan-migration.md`) (plan 2026-11-30-001) | `feature/content-mcp-tools` |
| Content planning, U5: an idea bank per brand (topic, rubric, description, source link, priority, who proposed it, new / taken / dropped) with filters, a quick add and a side panel; "Make a publication" writes a publication from the idea through the publication rules, links both ways and marks the idea taken in one transaction; a rubric balance per brand and period (this week, this month, a range) comparing each rubric's share of published and planned publications with its target, beside the calendar and the idea bank, with a drift threshold in Settings → Content (10 points by default); guests of a project see neither; MCP `list_ideas`, `create_idea`, `idea_to_content`, `get_rubric_balance`, kept out of the run log; migration `0066` (plan 2026-11-30-001) | `feature/content-ideas-and-rubric-balance` |
| Content planning, U6: a media library per brand – assets (cover, banner, card, screenshot, video, other) with networks, a size preset or width × height, tags, a status and "used at", and versions that each claim an uploaded file and can be rejected with a reason; a Media tab with filters, thumbnails and drag-and-drop upload, and an asset panel that checks an image's pixel size against the chosen preset; a publication pins asset versions in order, attached from the library on its card – the approval snapshot and its hash cover them, any media change on an approved publication sends it back to draft, and a newer asset version changes no publication; a guest sees no library, only the files of a publication they can see; MCP `upload_asset`, `list_assets`, `attach_asset_to_content`, `detach_asset_from_content` (a change to an approved publication waits for a person); migration `0068` (plan 2026-11-30-001) | `feature/content-media-library` |
| Content planning, U7: CRM touches – a comment or reply batch links to a lead, contact or company from its card ("Link to CRM") as a `social_comment` sales activity that marking published completes with the live link, and unlinking cancels while planned; the lead and company cards list their social touches with network, status and link; "Log a reply" records what a lead wrote back (a DM included: DMs are never publications) with an optional follow-up; a CRM reader who cannot open the brand's project sees a touch as channel, date and status only on every CRM read path; MCP `link_content_to_lead`, `list_lead_touches`, `log_lead_reply`; seeded fields LinkedIn profile (contacts) and Priority A/B/C (leads); migration `0067` (plan 2026-11-30-001) | `feature/content-crm-touches` |
| Content planning, U8: a daily digest of tomorrow's publications in the notifications – once a day at a workspace hour (Settings → Content, 17:00 by default, in the workspace time zone) to each person who approves in a brand or is assigned a publication tomorrow, grouped by brand with time, account, type, topic and status, anything not approved flagged, opening tomorrow in the day list; never to agents or guests; email under its own profile switch; the `content_digest_runs` ledger keeps it to one per person a day; `content.submitted/approved/returned/published` start automations, with a brand filter, the run told the item's id, brand and status and to read it with `get_content`; the Content module in the PRD and the SMM team guide (`docs/content-smm-process.md`); migration `0069` (plan 2026-11-30-001) | `feature/content-digest-and-triggers` |
| Agents in the Content section work like a person with the same project role: they create, edit and delete brands, accounts and rubrics, and approve or return publications when a person tells them to, under the same rank checks and logged as themselves; MCP adds `create_brand`, `delete_brand`, `add_brand_account`, `update_brand_account`, `set_rubrics`, `list_networks`, `create_network`, `update_network`, `approve_content`, `return_content`, `pause_content`, `comment_on_content`, `delete_content`, `update_idea`, `delete_idea`, `update_asset`, `reject_asset_version`, `delete_asset`, and `update_brand` is a direct edit; deletes wait for a person under "Ask before irreversible actions"; a test fails a content write route without a tool; a personal agent also holds `crm.read` and `crm.write` (still within its owner's; a client connected before reconnects to get them) (plan 2026-11-30-001, KD6 and KD8 revised) | `feature/agents-manage-brands-over-mcp` |
| "Ask the assistant" on more pages: a publication's card, a brand card and an idea (side panels), a project and an open knowledge-base page name their record, so "here" and "this post" mean it; a panel's record wins over the page beneath and hands "here" back when it closes; the assistant opens above side panels and a side panel keeps clear of it on a wide screen; the context block calls them a publication, a brand, a content idea, a project and a knowledge base page | `feature/assistant-on-content-and-project-pages` |
| A self-sufficient Content module, 1: an easy first post – "New publication" opens on the text with the account used last, tomorrow at the usual hour and the rubric furthest below its target filled in, the rest folded, saved as a draft or submitted in one step, and unsaved text kept in the browser; the card has the same order and names what keeps a draft from review; a guided start creates a brand with its first account, a general rubric and, if needed, its project; a brand without rubrics submits without one; `POST /content/brands` and MCP `create_brand` take accounts and rubrics in one transaction (plan 2026-12-24-004) | `feature/content-easy-first-post` |
| A self-sufficient Content module, 2: AI in the editor – under the text of a new publication and on its card: a draft from an idea or a few words, a shorter text, the brand's tone, adapted to the network; the answer is a suggestion with its changes and the text checks, used or dismissed by the person and undoable; it runs as a turn of the ordi assistant with no tools (its switch, credential, permission and monthly limits), written by the brand card with confirmed facts only; `POST /content/suggestions`; MCP `get_writing_brief` gives an agent the same rules and task; `assistant_conversations.kind`, migration `0080` (plan 2026-12-24-004) | `feature/content-ai-in-editor` |
| A self-sufficient Content module, 3: "To publish" – approved publications overdue or due today, each with the approved text to copy, the media to download, the network to open and the field for the link, the next seven days folded; marking published is held to the snapshot's hash; a reminder at a publication's time to its assignee, author or approver (`content.publish_due`, its own email switch), once per publication and time, and one message for what was approved after its time; `GET /content/publish-queue`, MCP `list_to_publish`; `content_publish_reminders`, migration `0081` (plan 2026-12-24-004) | `feature/content-to-publish-today` |
| A self-sufficient Content module, 4: one post on several networks – a new publication takes several accounts of a brand, one text for all until a version gets its own, and is saved as linked publications in one transaction, each with its own review and approval; the card lists the others under "Also on" with their statuses, adds one and copies the text to versions still being written; a preview per network with its limit and an approximate "more" cut; `POST /content/items` and MCP `create_content` take `also`, the card and `get_content` list the group (plan 2026-12-24-004) | `feature/content-several-networks` |
| A self-sufficient Content module, 5: publishing to Telegram – a brand's Telegram account is connected to its channel with a bot token (checked, encrypted, never shown again), and approved posts and threads then go out at their time by themselves, the approved snapshot with its media; one delivery per approval, retried only when nothing was sent, never after an unclear answer, which a person settles; states and reasons on the card and in "To publish", "Publish now", `content.publish_failed` to whoever publishes it; a publisher interface for the next network; `PUT/DELETE /content/accounts/:id/channel`, `POST /content/items/:id/publish-now` and `/delivery/settle`, MCP `connect_channel`, `disconnect_channel`, `publish_content_now`, `settle_content_delivery`; `content_channels`, `content_deliveries`, migration `0090` (plan 2026-12-24-004) | `feature/content-publish-to-telegram` |
| A self-sufficient Content module, 6: client approval by link – a client without an account opens a page with the publications in review it was made for, each as it will go out, and approves it or returns it with a comment; held to the version and snapshot shown, recorded as "via client link" with the name typed; the link expires and can be turned off, and shows when it was opened; `/r/:token`, `GET/POST /content/review-links`, `DELETE /content/review-links/:id`, MCP `create_review_link`, `list_review_links`, `revoke_review_link`; `content_review_links`, `content_review_link_items`, migration `0091` (plan 2026-12-24-004) | `feature/content-client-approval-link` |
| Photos and files where a post is written – picked, pasted or dropped into the composer, or added on the card, put into the brand's media library and pinned in order, to every version of the post; no change to the API or MCP (`upload_asset`, `attach_asset_to_content`) (plan 2026-12-24-004) | `feature/content-files-while-writing` |
| Desktop tray menu: open ordi, a new task, the assistant, stop the running timer, Inbox with its count, My tasks, updates, start at login, settings and quit, in English and Ukrainian; a menu bar image that follows a light or dark macOS menu bar; the hidden window stays live on macOS, so counts and the timer are current (`docs/desktop.md` §4a) | `feature/desktop-tray-menu` |
| A new ordi icon, a ring with a dot, drawn everywhere from one SVG: the macOS, Windows and Linux app, the browser tab, the sign-in and setup pages and the README (`docs/desktop.md` §5); what the tray shows is in the row for `fix/tray-icon-is-the-ordi-mark` | `feature/orbit-icon` |
| Closing the desktop window keeps ordi in the tray, with notifications, the timer and quick add; said once, with a switch in Preferences to quit on close as before; start at login opens in the tray; a desktop without a tray still quits on close (`docs/desktop.md` §4b) | `feature/close-to-tray` |
| The tray icon is always the ordi mark: on macOS the number waiting in the Inbox stands beside it (99+ above 99), on Windows and Linux the dot turns lime while something waits; the tooltip says how many wait (`docs/desktop.md` §4a) | `fix/tray-icon-is-the-ordi-mark` |
| An automation that found nothing no longer sends a report: its run says so in its report (`nothingToReport`), and under the new notify policy `when_found`, the default for new automations, it stays out of the Inbox and shows in the run history as "Nothing to report"; failures, questions and proposals always arrive, `always` still delivers every report, and existing automations keep their setting; migration `0087` (plan 2026-12-24-003, U5) | `feature/automations-quiet-when-nothing-found` |
| A task given to an agent keeps a responsible person: the human assignee beside the agent, kept or added when the task is given and removable by hand; people and agents apart in the picker and on cards ("Olena · with Coder agent"); My tasks, the dashboard and `list_my_tasks` mark such a task with the agent and its state (working, needs you, stopped, done); dashboard widgets count its hours once | `feature/person-stays-responsible` |
| Suggestions, 1: ordi notices what has not happened and offers the next step in Inbox ("ordi noticed") and above a new assistant conversation; each says why, shows what its action will make, and is accepted, edited first, put off, dismissed or discussed; three a day by default within the person's hours, at most two of a kind, the rest under "more"; closed by itself when no longer true and silent once decided; switches per kind for the workspace and the person; MCP `list_suggestions`, `get_suggestion`, `edit_suggestion`, `accept_suggestion`, `snooze_suggestion`, `dismiss_suggestion`, `reopen_suggestion`, `get_suggestion_settings`, `update_suggestion_settings`; the first check: a won deal without a project; `POST /projects` and MCP `create_project` take `dealId` and link the deal in the same step (plan 2026-12-24-003) | `feature/suggestions-engine` |
| Suggestions, 2: six more checks in Inbox and the assistant: a client who wrote and got no answer for 2 working days, a lead quiet for 5 days or a deal for 10, a task 3 working days in review, a task due on the next working day and not started, a publication going out by the next working day unapproved, and a brand with nothing for next week; an answer or a follow-up is finished from a draft, copied and recorded as sent in one step (`POST /sales-activities` and MCP `schedule_sales_activity` take `completed`), or planned, a stuck task is asked about or marked done, up to three posts are approved with their exact text shown; Inbox draws only the sections with something in them (`docs/prd.md` 14.3a, plan 2026-12-24-003) | `feature/suggestions-first-checks` |
| Suggestions, 3: hours nobody invoiced. When a month closes, whoever writes invoices sees "18 hours not invoiced: Lumen Studio" with the period, the projects and the draft's own lines and total, one card per client and currency; one click makes exactly that draft, "Edit first" opens Bill hours with the same selection; hours with no rate are counted with a link to the rate; retainers, fixed prices and leftovers under an hour stay silent (plan 2026-12-24-003) | `feature/suggest-unbilled-hours` |
| Suggestions, 4: an overdue invoice nobody chased. From three days late, with money still owed and no reminder rule about to write, whoever sends invoices sees the reminder already drafted: by how late it is, in the invoice's language, with the address and the amount; it can be edited before it goes. A week after a reminder that did not help it comes back and says so. The invoice page has the same "Remind" and lists the reminders that went out (MCP: `preview_invoice_reminder`, `send_invoice_reminder`) (plan 2026-12-24-003) | `feature/suggest-overdue-reminder` |
| Several assistant conversations at once: while one works, another is started, each with its own draft and its place in the text; the list says in words which are working, waiting to start, answered, failed or need an approval, those that need the person first, and the history button shows when another one has something for them; search over titles and messages, archived conversations included, opens at the message found; a person runs two turns at a time, the rest wait (plan 2026-12-24-003, U6) | `feature/assistant-several-chats` |
| Skills: a good chat with the assistant becomes a named instruction, run again by that name. "Save as a skill" on a chat drafts it (a turn without tools, `POST /skills/drafts`) with rules in place of ids, dates and one-off names, and nothing is saved until the person presses Save; it can be written by hand too. Run with "/" in the composer, from the command palette, from the list, or in words ("run my weekly review"); text beside it is this run's details, the open page still means "here", and the chat shows the skill by name. Private or shared with the workspace: a shared one runs with the rights of whoever runs it, only its owner edits it, an `agents.manage` holder can delete it, and it stays when its owner leaves. Somebody else's skill shows its author and instruction for a "Run" the first time and after every change (`assistant_skill_consents`), and so does one's own that a token wrote, and a skill that changed after it was picked is refused. Automations → Skills manages them; MCP `list_skills`, `get_skill`, `create_skill`, `update_skill`, `delete_skill`, where every save waits for approval under "Ask before irreversible actions"; migration `0094` (plan 2026-12-24-003, U7, R23) | `feature/assistant-skills` |
| An automation can be tried in a dry run that changes nothing: "Try it", in the form before saving and on a saved automation, runs it for real on today's data, shows each thing it would do as a sentence ("Would comment on ORD-12"), what would wait for approval, and the report it would send; an event automation is tried on a past event, the latest matching one unless another is picked. A result is shown only for the exact version it was of; after a change the form says that this version has not been tried. Every MCP tool that is not a read is recorded instead of run, by its kind, and the run's token is refused by the API on every write as well; connector tools run only if marked read-only. Counts towards the person's month, starts nothing, and stays out of the Inbox and the run history. "Make it an automation" on a skill opens the form with its instruction; `POST /automations/dry-runs`, `GET /automations/dry-runs/:runId`; migration `0095` (plan 2026-12-24-003, U7, R24) | `feature/automation-dry-run` |
| Accepting a quote takes an emailed code: a link can be forwarded, so on the quote's page the client picks one of their addresses, shown masked, and enters six digits sent there; ten minutes, five tries, for that quote and that version only. The quote says how it was accepted: confirmed by a code and at which address, from the link alone when there is no mail server, or recorded by a teammate; when the client has no address to send a code to, both sides are told. Declining takes no code. Nobody gets stuck: the page says what to do when the email does not arrive and has "Ask a question", the team sees what became of the last code and can mark the quote as accepted under their own name (MCP: `mark_quote_accepted`) (plan 2026-12-24-005, U5) | `feature/client-confirms-with-email-code` |
| Dictate to the assistant: a microphone in the composer puts what was said at the cursor and never sends it, in the conversation it was started in; the workspace's own transcription (Settings → Agents → Voice: OpenAI or a server that speaks its API, off by default) takes Ukrainian and English in one sentence and knows the names of the person's projects, and works in the desktop app; without it the browser's own recognition is used, one language at a time; the person is told once where the sound goes, and ordi stores none; `POST /assistant/transcriptions`, `assistant_voice_settings`, migration `0092` (plan 2026-12-24-006, U1) | `feature/dictate-to-the-assistant` |
| A won deal becomes a project in one step: "Set up the project" on the deal, in the suggestion and after a move to won opens one dialog filled from the deal and its accepted quote: name, budget before tax, lead, dates, quote lines as milestones or tasks, and a brief of everything promised, which AI can rewrite on request; the quote and its invoice move to the project, a second click opens the project already made, and the deal, the quote and the project link to each other (MCP: `get_project_draft`, `create_project`) (plan 2026-12-24-005, U1) | `feature/won-deal-becomes-project` |
| A project's budget in money, hours or both, for the project or for each month: the overview shows what is used, what it comes to at the end by the estimates or the pace, and about which day it runs out; hours without a rate and other currencies are named, not added. At 75%, when the forecast is above it and when it is used up, a suggestion says so once and offers to raise it. People without access to finance see the hours only (MCP: `get_project_budget`, `set_project_budget`, `remove_project_budget`) (plan 2026-12-24-005, U2) | `feature/project-budget-warns-early` |
| What was agreed with a client, and what they ask for besides: a quote says what is included, what is not and how many rounds of revisions there are, on its page and in the PDF, and its project gets a copy. A request from the form, email or Slack, a client's comment and a task marked as theirs are compared with it by AI on the lead's turn (switch per project, at most 10 a day), with the reason and the line it rests on, or by hand beside the scope; the person's answer always wins, and rounds of revisions are counted. ordi tells the lead when something looks outside; the client never sees any of it (MCP: `get_scope`, `set_scope`, `list_client_requests`, `create_client_request`, `get_scope_check`, `set_request_verdict`) (plan 2026-12-24-005, U3) | `feature/client-requests-compared-with-scope` |
| Write to the assistant from Telegram: an admin connects the workspace's own bot (Settings → Agents → Messengers), each person links their account with a one-time code from their profile, and the bot answers in the private chat as their ordi assistant, with their access; forwarded and quoted text is content, not a request; the conversation is an ordinary one in the panel, marked Telegram; project secrets, salaries and personal data are never in reach there, and amounts of money only after "Show amounts in messengers" is switched on; polling or webhook, each update handled once, each answer sent once; access is asked again at every step, and unlinking or deactivating a person stops it at once; `messenger_*` tables, `api_tokens.restriction`, migration `0101` (plan 2026-12-24-006, U2) | `feature/assistant-in-telegram` |
| Approve in Telegram what the assistant proposes: an action that waits for approval arrives in the chat as a message of its own with Approve and Decline, saying what would happen to which record, to whom it goes and what it replaces, with an amount only where amounts are shown; what leaves the company is asked a second time, with a button that names the action and the recipient; a button works once, only for the account it was sent to, and only while the record is as the message said, otherwise nothing runs and a new message asks again; the message then shows the outcome, also when the decision was made in ordi; the activity log says it was approved from Telegram; `messenger_buttons`, `agent_proposals.decided_in`, migration `0102` (plan 2026-12-24-006, U3) | `feature/approve-in-telegram` |
| Talk to the assistant in Telegram with voice messages: a recording is transcribed by the workspace's own service (Settings → Agents → Voice), the recognised text is shown back and then answered like a written message; round videos and sound files work too; a forwarded recording or a sound file is content, not a request; at most 3 minutes and 10 MB; the person is told once which service hears them; the chat keeps its order while a recording is listened to, and nobody else waits; ordi keeps no recording; `messenger_updates.hearing_until`, `messenger_links.voice_told`, migration `0103` (plan 2026-12-24-006, U4) | `feature/voice-in-telegram` |
| ordi's suggestions can arrive in Telegram: off until the person switches them on, in Profile → Assistant in messengers, with `/suggestions_on` in the chat or over MCP (`update_suggestion_settings`); each of the day's places becomes one message, within the same daily limit, hours, working days and switches per kind as in Inbox, and never a day late; the words, the preview and the action are the Inbox's; buttons run the action, put it off or mark it as not needed, with the same rules as an approval there (once, only for that account, only while the facts are as the message said, a second question for what leaves the company); what has to be written or chosen first links to ordi; decided anywhere, the message says so and loses its buttons; replying to it starts a conversation about it; while amounts are not shown in messengers, suggestions that need finance are not sent and amounts are left out of the others; `PATCH /messengers/telegram/link`, `messenger_links.suggestions`, `messenger_messages.suggestion_id`, `messenger_buttons.suggestion_action`, migration `0104` (plan 2026-12-24-006, U4) | `feature/suggestions-in-telegram` |
| An extra to a running project goes to the client as a change order: from a request outside the scope, from the suggestion about it or by hand, one dialog with what will be done, hours, price at the project's rate, days added to the end and tasks, described by AI on request. The client reads it on its page and in the PDF and accepts with a code; then, once, the tasks appear in the project, the end date moves and the budget counts it, and it becomes an invoice like a quote. Declined, the request waits for another answer. A suggestion tells when something accepted has no invoice yet (MCP: `create_change_order`, `list_quotes` with `kind`) (plan 2026-12-24-005, U4) | `feature/change-orders` |
| One page for the client: their portal shows first what waits for them (quotes to answer, posts to approve, invoices to pay), then how their projects go in a sentence, with a note from the team, the stages and the billable hours, then their documents. The team chooses the sections, the projects, the language and the last day of the link, looks at a preview and sees when the client last opened it; a private project never appears, and a portal already in use stays as it was (MCP: `get_client_portal`, `set_client_portal`, `get_client_note`, `set_client_note`) (plan 2026-12-24-005, U6) | `feature/client-page` |
| Talk to the assistant in Slack direct messages: the Slack app that posts notifications and takes `/ordi` also answers people in their direct message with it, once an admin switches that on (Settings → Agents → Messengers) and each person links their account with a one-time code; the same turns, limits, approvals with buttons, suggestions and voice clips as in Telegram; a thread is a conversation of its own and is answered in itself; commands are plain words ("new", "stop", "help", "suggestions on"), because Slack keeps the slash for its own; shared and quoted messages are content, not a request; an app connected earlier keeps working and the card says which scopes and settings it lacks, with the manifest to paste; connecting the same app again loses nothing; suggestions go to one messenger at a time; needs a public https `API_URL`; `messenger_threads`, `messenger_messages.thread_id`, `messenger_updates.place`, `slack_connections.app_id`, `messages_seen_at` and `presses_seen_at`, migration `0105` (plan 2026-12-24-006, U5) | `feature/assistant-in-slack` |
| An automation says what made it: "Created by Olena via ordi assistant", and the client or agent that last changed its instruction or trigger; nothing is said of one made by hand, and a change by hand clears the second. Runs keep the run that queued them (`agent_runs.origin_run_id`). Migration `0108` | `feature/automation-created-via` |
| Agents work with automations over MCP as a person does on the page: list and read them with their runs, create on a schedule or an event, change, switch, delete, run now and try without changing anything (`list_automations`, `get_automation`, `get_automation_run`, `get_automation_options`, `list_automation_events`, `create_automation`, `update_automation`, `delete_automation`, `run_automation`, `try_automation`, `get_automation_trial`, `stop_automation_trial`). A person's own agent always asks its owner before saving one; a team agent makes only ones that run as itself; a token narrower than its person neither saves one nor reads what a run found; a run of an automation only reads them; a messenger has none of it. The approval shows the whole instruction, when it runs and as whom, and an owner is told of what was done without one | `feature/automations-over-mcp` |

## Shipped

### v1.43.0

- Project secrets: a new resource kind for client credentials, with
  paste-to-fields, Show/Copy, expiry reminders and three-layer access
  (workspace role × project role × audience; migration `0045`)
  ([PR #149](https://github.com/romirom11/ordi/pull/149), [PR #151](https://github.com/romirom11/ordi/pull/151), [PR #152](https://github.com/romirom11/ordi/pull/152)); MCP `list_project_secrets` / `check_project_secret`
  return metadata and env var names, never values ([PR #153](https://github.com/romirom11/ordi/pull/153)); agent runs
  get them as `SECRET_*` env vars, with values redacted from run writes and
  a push refused when a commit contains one ([PR #156](https://github.com/romirom11/ordi/pull/156)).
- Encryption key hardening: production refuses a missing or all-zero key,
  the quick-start compose generates one into `ordi_keys`, and the key can be
  rotated with `ENCRYPTION_KEY_PREVIOUS` and `rotate-encryption-key.ts`
  ([PR #150](https://github.com/romirom11/ordi/pull/150)).
- One Resources block on the project overview: links, files and KB pages in
  one ordered list (migration `0044`) ([PR #148](https://github.com/romirom11/ordi/pull/148)).
- Milestone side panel (tasks, rename, quick add) and renaming files
  ([PR #147](https://github.com/romirom11/ordi/pull/147)).
- Configurable intake form with a live-preview editor, custom fields, file
  uploads, receipts, token rotation, a database-backed rate limit and a
  website embed; fixes the public form, which could not submit (migration
  `0046`) ([PR #154](https://github.com/romirom11/ordi/pull/154)).
- Profile split into sections, with personal MCP moved there from
  workspace settings ([PR #155](https://github.com/romirom11/ordi/pull/155)).
- Project creation: active-only searchable pickers, an editable page right
  after create, MCP `create_project` ([PR #146](https://github.com/romirom11/ordi/pull/146)).

### v1.42.0

- Deleted projects can be restored ("Deleted projects" on the Projects
  page); the key goes back to the pool (migration `0043`), deleting saves
  running timers and stops agent runs, and workers, time, finance, CRM and
  KB views skip deleted projects ([PR #143](https://github.com/romirom11/ordi/pull/143)).
- Project settings open as a side panel over the project list and gain a
  Danger zone with Delete project ([PR #143](https://github.com/romirom11/ordi/pull/143)).
- CSV round trip: rows with an `id` / task ref update instead of
  duplicating, full lead fields, shared task columns, semicolon files, a
  period for the time export, formula-safe cells ([PR #143](https://github.com/romirom11/ordi/pull/143)).
- Desktop: updates download in the background and wait in a single sidebar
  row ([PR #138](https://github.com/romirom11/ordi/pull/138)); the swipe no
  longer slides the whole window and follows the active tab's history
  ([PR #142](https://github.com/romirom11/ordi/pull/142)).

### v1.41.0

- Bitbucket Cloud integration: a workspace connects with a token (an
  Atlassian API token + email, or an access token), the webhook is registered
  on the repository when it's linked to a project, branches/commits/PRs are
  linked to tasks, AI agents push and open PRs ([PR #130](https://github.com/romirom11/ordi/pull/130)).
- A KB page / task description no longer hangs on "Saving…" when Save is
  rejected after realtime has already brought in someone else's version.
- Desktop: sign-in for the GitHub App, GitHub OAuth, Slack and MCP connectors
  opens in the system browser (`startExternalFlow`) rather than in the app
  window; the MCP connector finally authorises from the desktop. Two-finger
  swipe back/forward on macOS and Linux.
- New installs start on Glass Dark; the sidebar and side panels slide in
  rather than popping into place; the Intake settings show only what's
  relevant.

### v1.40.0

- A "Plan" tab instead of "Cycles": milestones with progress, due dates and
  "Pull open tasks into cycle", the current cycle broken down by milestone.
  Cycles are switched on per project; tasks have a "Cycle" field, the list
  filters and groups by it, and the bulk panel sets a milestone or a cycle.
- Project page: settings in a side panel, the overview starts with the
  description and no empty blocks, the Intake tab appears only when intake is
  enabled, the project list flags *At risk* / *Off track*.
- Multiple email senders (Settings → Email): each with its own From, Reply-To
  and SMTP login; a system sender and one for invoices; choosing the From when
  sending an invoice (migration `0042_email_delivery_sender`).
- Integrations as a list, with each one's settings in a side panel.
- Glass: Urbanist Cyrillic, floating task view controls, a single fill for
  the selection.
- MCP: `create_milestone`, `update_milestone`, `create_cycle`,
  `complete_cycle`; `milestone` in the task tools.

### v1.39.0

- A second interface style – Glass (workspace menu → Style), in light and
  dark themes; Classic stays.
- Credit notes count towards the invoice balance everywhere; monthly schedules
  on the 31st stay in their own month.
- Security: API tokens can't manage tokens, read-only tokens don't write,
  turning off 2FA requires a code, cost rates require the expenses permission,
  MCP `upload_attachment` fetches only public URLs.

### v1.38.0

- MCP creates subtasks and puts tasks into cycles (`parentId`, `cycle`);
  `get_project_schema` returns cycles.
- Task status can be changed straight from the row in "My tasks".

### v1.37.0

- A Codex runtime for AI agents alongside Claude Code: an OpenAI API key (with
  any OpenAI-compatible Base URL) or a ChatGPT subscription (migration
  `0041_codex_base_url`).

### v1.36.2

- MCP `upload_attachment`: images inside the task text, or a file in the
  record's Files section.

### v1.36.1

- The invoice totals block without repetition: the subtotal only alongside a
  discount or tax, "Total" only alongside a payment, otherwise a single
  "Amount due" line ("Paid in full" once the invoice is closed). The same in
  the PDF, on the public pages and on the invoice page in the app.

### v1.36.0

- Invoices are editable: one form (create and edit, an "Edit" button on the
  invoice page) with the issue date, an optional due date, currency, document
  language, a tax rate for all line items, a discount and line items; line
  items lock once the invoice is sent, everything else can always be edited.
  The due date is optional (`invoices.due_date` nullable, migration 0040): an
  invoice without a due date is open but never overdue, gets no reminders and
  stays out of the expected-payments calendar. Dates in the document are
  written out in words in the document's language ("28 вересня 2026 р.", i.e.
  28 September 2026), the internal status has been removed from the PDF, the
  tax line appears only when there is tax, with the rate's name
  ("Tax (VAT 20%)"), plus a discount line.

### v1.35.1

- Built-in file storage no longer depends on the MinIO images, which stopped
  being served anonymously (first on Docker Hub, now on quay.io too, which
  made deploys with the `minio` profile fail on `minio/mc: unauthorized`): the
  `minio` and `minio-init` services have been replaced by a single `s3`
  service running RustFS (Apache-2.0, S3-compatible API, published on Docker
  Hub). The API now creates the bucket itself at startup, waiting while the
  storage container comes up; the old `COMPOSE_PROFILES=minio` and
  `http://ordi-minio:9000` keep working. MinIO data is moved over with a
  one-off `rclone sync` (docs/deployment.md §4).

### v1.35.0

- Invoices and quotes: the PDF is rendered by the API itself via pdfkit
  instead of the optional Typst binary, which wasn't in any image (so every
  invoice came out as a monospace fallback with no logo, colour or payment
  details, and with broken Cyrillic). A branded document: an accent stripe and
  colour, the logo, both parties' details, a table with line wrapping and page
  breaks, totals with an "Amount due" block, payment details, notes, terms,
  a footer, page numbers; the Liberation Sans font (OFL) in
  `apps/api/assets/fonts`, labels in the document's language (uk/en).
- The public invoice page opens: the link from the email and the PDF
  (`/i/<token>`) returned raw JSON because the public API at the root shadowed
  the built SPA; browser navigation to `/i/`, `/q/`, `/portal/`, `/intake/`,
  `/careers/` now gets the page, fetch gets JSON. The public
  `/i/:token/pdf` serves the document instead of a 501, and `/q/:token/pdf`
  has been added. The public quote page read a structure the API didn't
  return and was empty – fixed; it shows the branding, the parties and a PDF
  button.
- Details are set once: your own in Settings → Invoices (legal name,
  EDRPOU/IPN tax ID, address, email, phone → `legal_details`), the client's on
  the company page (legal name, code, address → a fixed-shape
  `companies.address`). The same places hold the default notes and terms that
  every new invoice and quote starts from; notes and terms are edited on the
  invoice page, which also shows the "From" and "Bill to" blocks. The logo is
  stored as PNG (pdfkit doesn't embed WebP); the panel prompts you to
  re-upload an old WebP logo.
- Sending an invoice either really sends it or says why not: previously "Send"
  set the status to sent and showed success even when the email didn't go out
  (without SMTP the API only wrote a line to the log; without a company email
  it skipped sending). The button is disabled with an explanation until email
  is set up; the confirmation dialog shows the sender, the recipient (editable,
  pre-filled with the company email), the subject, body and attachments; the
  API refuses without a recipient or a mail server, returns a transport error
  as is, and the invoice stays a draft; every send is recorded with the
  address and visible in the timeline.
  `GET /invoices/:id/send-preview`; quotes get the same refusals.

### v1.34.0

- Agent runs execute in a separate container out of the box: the
  `agent-worker` service is no longer a commented-out block in
  `docker-compose.prod.yml` but part of both compose files, and the API's
  built-in worker is switched off there (`AGENT_WORKER_ENABLED=0`). The
  container that runs model-written code never holds `DATABASE_URL`,
  `ENCRYPTION_KEY` or `AUTH_SECRET`, on a fresh install too.
  `AGENT_WORKER_SECRET` is now required in `docker-compose.prod.yml` (the
  quick-start file has a placeholder), the `agent_work` volume is mounted only
  on the worker, `api` gained a healthcheck on `/healthz` that the worker
  waits for, and is reachable from the worker as `ordi-api`. Settings → Agents
  warns about a missing worker only when none is online.
- A question from an agent no longer loses work: a run in the `needs_input`
  status pushed nothing, and the checkout with the commits made before the
  question was deleted at the end of the run, so the follow-up after the
  answer resumed a session with files that were no longer on disk and created
  a branch with a different name. Now the work done goes as a WIP commit to
  the task branch, just as on a stop for a limit, a timeout or a cancellation,
  and the follow-up continues on it.
- `CLAUDE.md` at the repository root with the branch naming rule
  (`feature/`, `fix/`, `docs/`, `release/`).

### v1.33.1

- The agent worker stays online: every heartbeat after the first failed with
  `operator does not exist: text + integer`, because the
  `agent_workers.version` column stored the ordi version string, and the
  optimistic locking trigger, which attaches to every column with that name,
  tried to add one to it. 35 seconds after startup Settings → Agents showed
  the worker as offline, and a separate worker logged
  `agent worker heartbeat failed` every 15 seconds. The column is now
  `app_version` (migration `0039_agent_workers_app_version`, which also drops
  the trigger from the table), and `triggers.sql` attaches the trigger only to
  integer `version` columns.

### v1.33.0

- The agent worker runs without the database: the process that runs
  model-written code no longer needs `DATABASE_URL`, `ENCRYPTION_KEY`,
  `AUTH_SECRET`, S3 or SMTP. Moved out into its own container, it talks to the
  API only through `/api/v1/agent-worker/*` with the shared secret
  `AGENT_WORKER_SECRET` and holds only what the current run needs: Claude
  access, the repository token and the run's own token, which is revoked at
  the end. Claiming a run, the brief, the event log and the effects of
  completion on the task moved to the API side (`run-service.ts`); the worker
  inside `api` calls the same functions directly, so `docker compose up`
  hasn't changed. A ready-made `agent-worker` service in
  `docker-compose.prod.yml`; the working copies volume now sits on it.
- A run survives its own log and a push to a branch that has moved on: NUL
  bytes are stripped from events, a failed event write only warns, and before
  the push local commits are replayed on top of origin instead of a
  non-fast-forward refusal; `commit --amend`, `rebase`, `reset` and
  `branch -f` are forbidden to the agent.
- One closing comment per run, in the thread's language, addressed to a
  person: the platform duplicates the summary only when the agent wrote
  nothing itself; the brief names whom to reply to, `comment_on_task` accepts
  `mentionUserIds`, and `@Name` becomes a real mention.

### v1.32.0

- Git links: a single write path via the forge webhook (the same for an agent
  as for a person; the duplicate PR in `task_links`, which was never rendered
  anywhere, is gone), a unique index (task, type, ref) with migration 0038,
  one event per state transition (Redeliver doesn't open a PR twice). The
  webhook logs the reason when a delivery linked nothing, and Settings →
  Integrations shows the Webhook URL this instance expects – to check against
  GitHub, where a different URL means a 404 on every delivery.
- The image is published on every release: `ghcr.io/romirom11/ordi` (the API,
  the workers and the built web app in one container, `linux/amd64`) with the
  tags `1.32.0`, `1.32`, `1`, `latest`, `sha-<commit>`. The server no longer
  builds anything – `pnpm install` and the web build stay in CI. A green
  workflow means exactly "pull works": after the push the job logs out, pulls
  the tag anonymously, checks the digest, brings the image up with Postgres
  and requires `/healthz` to report this version and the web app to be served
  from the same port.
- The web Nginx image is gone (breaking for anyone pinned to it):
  `docker/Dockerfile.web` and `docker/nginx.conf.template` have been deleted –
  deprecated since v1.6.0, when the API image started serving the SPA,
  `/assets/*`, SSE and OAuth discovery itself. If you still run `ordi-web`:
  point the domain at the `api` service, port 3000, path `/`.
- The README describes what the product really does: the Features section
  was selling roughly two thirds of ordi (Slack, GitHub App, intake, CRM
  analytics and playbooks, receivables aging, the team calendar, field groups
  and the questionnaire, files, reactions and the wizard were missing) – now
  it mirrors the landing page, with every line checked against the API and the
  schema.

### v1.31.0

- Notifications reach the people they concern: each row is streamed
  personally to its recipient as `notification.created` instead of riding on
  the whole project's event – "you've been assigned a task" no longer reaches
  the whole team (nor raises an OS notification on every desktop). The event's
  author, deactivated accounts and agents are dropped; a comment reaches the
  task's author, its assignees and everyone who has already replied, not just
  those mentioned; a paid invoice, a recorded payment and an
  accepted/declined quote finally have recipients; a mention on a page reads
  as a mention on a page and opens the page. Comments, page mentions, merged
  PRs, payments and declined quotes have their own toggles in the email
  settings ([PR #81](https://github.com/romirom11/ordi/pull/81)).
- Lead export with every field: `/export/leads.csv` writes one row per lead
  with all the columns, related names (company, contact, owner, labels, next
  action, deal) and lead custom fields; the Export button next to the filters
  returns exactly what's on screen, without the 200-row limit; a UTF-8 BOM so
  that Excel doesn't mangle Cyrillic ([PR #84](https://github.com/romirom11/ordi/pull/84)).
- Markdown files in the preview are shown as a document rather than raw text:
  the `markdownToDoc` converter in `@ordi/shared` parses a subset of
  CommonMark/GFM (headings, code blocks, quotes, lists, tables, inline marks)
  into a tiptap document, which is rendered by the same read-only renderer as
  notes and the KB. Raw HTML never reaches the page, links are
  http/https/mailto only, images become links
  ([PR #86](https://github.com/romirom11/ordi/pull/86)).
- "My leave" shows only your own requests: the card called the unscoped
  `GET /leave-requests`, which with `people.read` returns the whole workspace –
  in HR, other people's absences sat on your own page with a cancel button;
  `?scope=mine` has been added. Balances are untouched
  ([PR #85](https://github.com/romirom11/ordi/pull/85)).
- MinIO images from Quay: anonymous pulls of `minio/mc` and `minio/minio` on
  Docker Hub now return 401, which broke deploys with the `minio` profile;
  both are pinned to `quay.io/minio/…` releases ([PR #83](https://github.com/romirom11/ordi/pull/83)).
- The landing page caught up with v1.30: agents as team members, desktop
  sign-in via the browser, and "timesheet approval", which the product doesn't
  have, removed ([PR #82](https://github.com/romirom11/ordi/pull/82)).

### v1.30.0

- The leave balance is visible and can't be overspent: `GET /leave-entitlements`
  computes allocated/carried/used/pending/remaining per type, and before
  accrual it uses the type's annual quota; a request longer than the balance
  is rejected on submission (pending ones already counted) and again on
  approval, under a per-employee lock; the card shows the balance on your own
  page and on someone else's with `people.read`, and the request dialog shows
  the working days in the range and blocks overspending
  ([PR #75](https://github.com/romirom11/ordi/pull/75)).
- Editing comments on a task: the pencil on your own comment – and only on
  your own, nobody edits someone else's, a project admin moderates by deleting –
  opens the same editor in place, and an edited comment is marked
  "(edited)"; `PATCH /comments/:id` requires a non-empty body, notifies only
  new mentions and writes to the activity log
  ([PR #77](https://github.com/romirom11/ordi/pull/77)).
- Currency in Finance: the pickers offer USD/EUR/UAH from a single shared
  list, and a different stored code stays in the picker; income, subscriptions,
  a new company and a deal start in the workspace currency rather than USD
  ([PR #78](https://github.com/romirom11/ordi/pull/78)).
- PRs from agents follow the repository's template: the description is built
  from the agent's report (change, verification, risks) with a link to the
  task, and commits carry the task key where the convention allows, otherwise
  as a `Refs:` trailer
  ([PR #79](https://github.com/romirom11/ordi/pull/79)).

### v1.29.4

- English branch names for tasks in any language: before cloning, the worker
  asks haiku (one turn, no tools, via the Agent SDK, so it works with a
  subscription) for a 3–6-word slug from the task's title and description;
  with no answer, transliteration remains; Retry renames a branch that never
  made it to origin
  ([PR #76](https://github.com/romirom11/ordi/pull/76)).

### v1.29.3

- Branch names for Cyrillic task titles: the slug transliterates Cyrillic and
  strips diacritics instead of throwing away every non-ASCII letter, so a task
  with a Ukrainian title no longer gets a `feature/ord-26-` branch with no
  tail; no trailing hyphen when nothing is left of the title
  ([PR #74](https://github.com/romirom11/ordi/pull/74)).

### v1.29.2

- Sessions live on between runs: the Claude Code home lives in
  `tasks/<taskId>/harness` on the `agent_work` volume, so follow-up and Retry
  really do continue the conversation; if there's no session, the run starts
  afresh from the task branch rather than failing; task directories with no
  runs for 30 days are cleaned up.
- An early stop loses nothing: a rate limit pushes the work and continues the
  same session, the sessionId and branch are written straight away, an error
  during finalisation pushes before failed, the push uses a fresh installation
  token, a failed `rev-list` doesn't mean "nothing to push"; only real work
  goes into the commit (no `node_modules`, `dist`, `.env*`, logs).
- Runs and tasks: one active run per task and agent (migration 0037),
  follow-up/Retry carry the branch, a comment made while queued isn't lost,
  closed tasks don't start an agent and stay closed, other agents' comments
  don't trigger runs, a run token can't cancel/retry.
- Runtime: the repository's `CLAUDE.md` is loaded, the `ordi` tools are in the
  prompt from the first turn, `BashOutput`/`KillShell`/`Skill` are allowed.
- Task page: the log shows the last 500 events and appends the stream, runs
  are polled while active, Retry only on the newest one, translations and
  links in agent notifications, a profile form allowing up to 2000 turns, with
  hints.

### v1.29.1

- An agent's unfinished work isn't lost: a run that hits the step limit, a
  timeout or a cancellation pushes what it has committed to the task branch
  without a PR, records the branch on the run and names the limit in its
  comment; Retry continues the same session from the same branch. The
  `max_turns` default goes from 60 → 200, migration 0036
  ([PR #71](https://github.com/romirom11/ordi/pull/71)).

### v1.29.0

- AI agents as team members: an agent is added to the team and assigned a
  task like a person, a worker inside `api` clones the repository, runs Claude
  Code via the Agent SDK with the ordi MCP and the allowed connectors, streams
  the log to the task page and takes the work through to a pull request;
  Claude is connected once per workspace (a subscription token or an API key),
  connectors are a library with a per-agent allowlist via the ordi gateway, a
  new `agents.manage` permission, an `Agent` role, migration 0035
  ([PR #69](https://github.com/romirom11/ordi/pull/69)).
- Deactivation hands work over: the dialog asks whom to give the open tasks
  to, or leaves them unassigned; closed ones aren't touched
  ([PR #70](https://github.com/romirom11/ordi/pull/70)).
- A deactivated assignee can be removed from a task: the picker keeps them in
  the list with a marker ([PR #70](https://github.com/romirom11/ordi/pull/70)).
- Moving a task to another project from the row's context menu: a new number
  with a redirect, status matched by name, custom fields by the target
  project's definitions, only for admins of both projects
  ([PR #70](https://github.com/romirom11/ordi/pull/70)).
- Quick task creation pre-fills the open project
  ([PR #70](https://github.com/romirom11/ordi/pull/70)).
- The expense currency is a list that defaults to the workspace's currency
  ([PR #70](https://github.com/romirom11/ordi/pull/70)).

### v1.28.0

- One person = one name: the lookup returns the name from the linked HR card,
  writing the card and renaming in the profile keep both sides in sync,
  migration 0034 backfills existing links; an invite links/creates a card, a
  card with an existing account's email links itself, and gaps show up in a
  banner in Employees ([PR #68](https://github.com/romirom11/ordi/pull/68)).
- The profile slims down: the questionnaire and leave moved to the employee's
  own card, and the profile links to it via "My HR card"
  ([PR #68](https://github.com/romirom11/ordi/pull/68)).
- MCP sees images in descriptions: image nodes travel as text, as
  `![title](url)` with signed links, and survive read-edit-write
  ([PR #68](https://github.com/romirom11/ordi/pull/68)).
- Labels can be edited from the picker: name, colour, deletion
  ([PR #68](https://github.com/romirom11/ordi/pull/68)).
- Task status changes straight from the list with a click on the icon
  ([PR #68](https://github.com/romirom11/ordi/pull/68)).
- Emoji reactions on task comments, as in Slack
  ([PR #68](https://github.com/romirom11/ordi/pull/68)).
- HR calendar: holiday names on two lines + a day popup with the full list of
  events ([PR #68](https://github.com/romirom11/ordi/pull/68)).

### v1.27.0

- Avatars everywhere a person is shown: historical records (comments, audit,
  activity feeds) don't lose the name and photo of deactivated users, the APIs
  return the photo along with the name, resourcing works for non-admins
  ([PR #63](https://github.com/romirom11/ordi/pull/63)).
- The recruiting tab can create a job opening and add a candidate from the UI
  ([PR #63](https://github.com/romirom11/ordi/pull/63)).
- One-click Slack integration: the app is created via the Manifest API from a
  configuration token + a guide with a ready-made manifest for the manual route
  ([PR #64](https://github.com/romirom11/ordi/pull/64)).
- Slack channel picker: alphabetical order, a padlock on private channels, a
  hint about `/invite @ordi` ([PR #65](https://github.com/romirom11/ordi/pull/65)).
- Company pickers are sorted alphabetically and searchable; a fetch limit of
  200 instead of the 50 newest ([PR #66](https://github.com/romirom11/ordi/pull/66)).

### v1.26.0

- Intake requests: a mailbox UI in the project settings, attachments from
  emails (shown on the request card and carried over into the created task), a
  `/ordi` slash command in Slack ([PR #62](https://github.com/romirom11/ordi/pull/62)).
- People opened up: the directory and a public slice of the card for everyone
  signed in, self-service leave in the profile + an approvals block for the
  manager, a holidays panel in settings + holidays don't use up leave days, a
  separate permission for documents, working write grants for field groups
  ([PR #62](https://github.com/romirom11/ordi/pull/62)).
- Project-level custom fields (managed by the project admin in the project
  settings); the task's custom fields block collapses
  ([PR #62](https://github.com/romirom11/ordi/pull/62)).
- Resizable right panel on task/project/CRM cards with the width remembered;
  a "Location" field on the employee card; avatars on desktop and in histories
  ([PR #62](https://github.com/romirom11/ordi/pull/62)).
- A release is published only after all the desktop bundles have been built
  ([PR #62](https://github.com/romirom11/ordi/pull/62)).

### v1.25.0

- A unified dashboard for every role: personal work tiles + a "Team, next two
  weeks" card (absences, holidays, birthdays) with a deep link into the HR
  calendar; the finance/pipeline widgets moved to Finance and custom
  dashboards ([PR #61](https://github.com/romirom11/ordi/pull/61)).
- An employee's personal contacts – via custom fields instead of hard-coded
  card rows; icons for fields and field groups
  ([PR #61](https://github.com/romirom11/ordi/pull/61)).
- Date picker: year/month grids on a click on the header; author avatars in
  comments; the people directory takes the full name from the HR card
  ([PR #61](https://github.com/romirom11/ordi/pull/61)).

### v1.24.0

- The knowledge base accepts PDFs: a page type (article/PDF) in the create
  dialog, the file goes through the existing attachments pipeline, a built-in
  viewer, file replacement, export as a link ([PR #59](https://github.com/romirom11/ordi/pull/59)).
- List state survives navigation: sorting, filters, search and tabs in
  CRM/projects/finance/time/HR via localStorage with validation
  ([PR #59](https://github.com/romirom11/ordi/pull/59)).
- Notification emails are no longer empty (task name, status, actor from the
  current DB state), the logo in emails via a public route
  ([PR #59](https://github.com/romirom11/ordi/pull/59)).
- People → HR with a "Calendar" tab: absences, holidays, birthdays (a new
  card field, a yearly event)
  ([PR #60](https://github.com/romirom11/ordi/pull/60)).
- Field groups as units of access: a "groups × roles + the employee
  themselves" matrix in Settings → Roles, server-side enforcement, self-filled
  groups = an HR questionnaire in the profile with a completion status
  ([PR #60](https://github.com/romirom11/ordi/pull/60)).
- Extended employee card: work/personal email, phone, Telegram, documents
  with a built-in PDF viewer; custom fields are visible on every entity with a
  detail card
  ([PR #60](https://github.com/romirom11/ordi/pull/60)).
- The first e2e suite (Playwright: KB PDF, HR calendar, questionnaire) with a
  separate CI job ([PR #60](https://github.com/romirom11/ordi/pull/60)).

### v1.23.0

- Custom field management in settings: editing (label, flags, deprecation),
  deletion with confirmation and an options editor for
  select/multiselect – the API has been able to do this for a long time, the
  UI could only create them
  ([PR #58](https://github.com/romirom11/ordi/pull/58)).
- Lead labels: a third label vocabulary (scope `lead`) in the shared table,
  `lead_labels`, a picker in the lead's rail as for tasks, chips in the leads
  table, `labelIds` in the API with an entry in the activity log
  ([PR #58](https://github.com/romirom11/ordi/pull/58)).
- A company filter on the leads tab; the "Work" queue spans the full page width
  ([PR #58](https://github.com/romirom11/ordi/pull/58)).

### v1.22.1

- CRM dropdown menus take their field's width instead of a fixed 240px –
  long names (of sequences, for example) no longer break onto two lines next
  to empty space ([PR #57](https://github.com/romirom11/ordi/pull/57)).
- Opening the next select closes the previous one: the click-outside listener
  moved to the capture phase, which the dialog's `stopPropagation` used to swallow
  ([PR #57](https://github.com/romirom11/ordi/pull/57)).

### v1.22.0

- Every native browser select in the CRM has been replaced with the
  SearchSelect component: an app-styled dropdown with search from 8 options
  up, keyboard navigation and actions in the menu (the lead's contact picker
  can create a contact on the spot); the company and contact rows in the
  lead's rail lead to the company record
  ([PR #54](https://github.com/romirom11/ordi/pull/54)).
- Column sorting: the leads and clients tables (statuses in funnel order,
  empty values last), the invoice/quote lists got a header that doubles as the
  sort controls, and so did profitability and the time reports; leads got a
  filter by owner
  ([PR #54](https://github.com/romirom11/ordi/pull/54)).
- Lead, deal and company cards on a single layout: content at full width, a
  flexible 280–400px rail, values wrap instead of being truncated, empty
  fields are hidden on read-only records, sales history – 8 rows with
  "Show all", the next action card offers Complete/Schedule
  ([PR #54](https://github.com/romirom11/ordi/pull/54)).
- MCP `update_lead`/`create_lead` no longer lose suggestedChannel and the
  other research fields; custom fields are open for leads end to end – API,
  MCP, settings and the lead card
  ([PR #54](https://github.com/romirom11/ordi/pull/54)).

### v1.21.0

- The lead's text fields (product, signal, source, channel, score) moved from
  the narrow sidebar to a "Details" card in the main column: values wrap
  instead of being truncated, labels no longer break onto two lines, the
  source link is shown as a domain with the check date beneath it
  ([PR #53](https://github.com/romirom11/ordi/pull/53)).
- Deal custom fields – likewise as a card in the main column; the sidebar on
  both pages keeps the short facts: status/stage, client, contact, project,
  owner, money, dates, files
  ([PR #53](https://github.com/romirom11/ordi/pull/53)).

### v1.20.0

- A created KB page is a visible KB page: new pages are born published (a
  draft is a deliberate choice at creation or via "unpublish"), existing
  pages were published by a migration, the page shows a Draft badge with a
  Publish button, and the tree shows a draft icon instead of a green dot on
  everything ([PR #52](https://github.com/romirom11/ordi/pull/52)).
- The page visibility rule (draft → editors; private → author and editors)
  applies everywhere a page surfaces, not just in the tree: search, the
  activity feed and audit trail, version history, backlinks, duplication and
  SSE events no longer give away the titles and bodies of pages the actor
  can't open ([PR #52](https://github.com/romirom11/ordi/pull/52)).

### v1.19.0

- Files go through the API: `POST /attachments` accepts the file itself
  (multipart) and generates the key on the server, `GET /files/:id/:token`
  streams the bytes instead of redirecting to the storage. A presigned URL no
  longer reaches the browser, so a self-hosted install doesn't need public
  access to MinIO, CORS or a port exposed to the outside ([PR #47](https://github.com/romirom11/ordi/pull/47)).
- In-app file previews: images, PDF, video, audio and text types; scriptable
  types (html, svg, xml) are served with `Content-Security-Policy:
  sandbox` ([PR #47](https://github.com/romirom11/ordi/pull/47)).
- Uploading several files at once; storage failures respond with a 422 naming
  the environment variable instead of a 500
  ([PR #48](https://github.com/romirom11/ordi/pull/48)).
- Built-in MinIO in the prod stack behind `COMPOSE_PROFILES=minio`: the same
  credentials as the api, and a one-off bucket initialisation
  ([PR #48](https://github.com/romirom11/ordi/pull/48)).
- Unique network aliases `ordi-db` / `ordi-minio` – on a shared PaaS network,
  generic names resolved to other people's containers
  ([PR #49](https://github.com/romirom11/ordi/pull/49)).
- A context menu on lead rows (new tab, copy link, company, status, owner,
  delete)
  ([PR #47](https://github.com/romirom11/ordi/pull/47)).
- Lead status colours: the tone follows whose move it is now, not how deep
  into the funnel the lead is; finished and postponed leads stay grey
  ([PR #50](https://github.com/romirom11/ordi/pull/50)).

### v1.18.0

- Working with leads in batches: checkboxes and a bulk panel in the leads
  table (reassign the owner / change the status of up to 200 leads at once,
  with the single-lead rules and a per-lead error report), CSV import of leads
  with automatic company creation and a dry run, CSV export, an honest warning
  about a truncated list ([PR #45](https://github.com/romirom11/ordi/pull/45)).
- An "Analytics" tab in the CRM: the lead funnel, a 30-day trend, lead → deal
  conversion, the pipeline by stage (raw and weighted), win rate and loss
  reasons; the deals part is hidden without `deals.read`
  ([PR #45](https://github.com/romirom11/ordi/pull/45)).
- Intake request triage: a "Requests" tab with a counter, accept as a task /
  reject with a reason and an email to the author; in the project settings –
  switching on the public form and a link to it
  ([PR #45](https://github.com/romirom11/ordi/pull/45)).
- Cycles can be completed: cycle details with progress and a burndown from
  daily snapshots, open tasks move to the backlog or the next cycle
  ([PR #45](https://github.com/romirom11/ordi/pull/45)).
- Moving a task between projects brings along the whole subtree, comments,
  relations, links, attachments, logged time and a running timer
  ([PR #45](https://github.com/romirom11/ordi/pull/45)).
- Task templates and recurrence rules got a UI in the project settings; task
  lists show a blocked indicator; the project list counts progress with a
  single aggregate query
  ([PR #45](https://github.com/romirom11/ordi/pull/45)).
- Milestones hold tasks: a milestone on the task, grouping and a filter in the
  task views, real completed counts in the overview; project files with
  membership-based access; pagination of the full task list and stable
  sorting ([PR #44](https://github.com/romirom11/ordi/pull/44)).

### v1.17.0

- The CRM through a new salesperson's eyes: a lead can be filled in by hand
  again (all the qualification fields are editable in place, the owner can be
  chosen), the Work queue gained a "scheduled ahead" bucket, and the row's
  action depends on the bucket; a company and a contact can be created
  straight from the lead; the conversion button is always visible and explains
  what it's waiting for; the dashboard counts sales alongside tasks
  ([PR #43](https://github.com/romirom11/ordi/pull/43)).
- The research JSON import is gone: it froze one external tool's output
  format into the DB schema and the public API (snake_case fields, a blocklist
  of job board hosts in the code). Along with it went `research_batches`, four
  `leads` columns, `POST /leads/import*` and the MCP tools
  `import_research` / `preview_research_import`. Leads stayed
  ([PR #43](https://github.com/romirom11/ordi/pull/43)).
- A new Sales preset role: the whole CRM plus read access to projects and
  finance. Playbooks are seeded with a starter set – three templates and a
  three-step sequence
  ([PR #43](https://github.com/romirom11/ordi/pull/43)).
- Lost writes in the CRM: a stale PATCH of a client/contact/deal responds
  with 409 instead of a silent 200 with someone else's data; deleting a lead
  removes its scheduled activities and stops its sequence; `GET /deals` and
  `GET /companies` are capped and paginated by ULID; a direct URL without the
  permission shows a "no access" page
  ([PR #43](https://github.com/romirom11/ordi/pull/43)).
- The rich text editor brought to completion: underline, colour and
  highlight, alignment, tables, callouts in four tones, collapsible blocks,
  code with highlighting for 17 languages, images, a block handle with
  drag-reorder. Blocks are declared once, so the slash menu, the toolbar and
  the handle menu no longer drift apart.
- Images in documents: paste, drop and a dialog. The document stores a signed
  non-expiring `/api/v1/files/<id>/<token>` path instead of a presigned URL
  that goes stale within an hour. `/attachments/presign` signs the key it
  issues, and `/register` won't accept it without the signature.
- Modifier clicks on list rows (Cmd/Ctrl and the middle button), a single
  shortcut scheme with a help sheet on `Shift+?`, and external links that
  finally open on desktop.
- The landing page at [romirom11.github.io/ordi](https://romirom11.github.io/ordi)
  ([PR #42](https://github.com/romirom11/ordi/pull/42)). The site has since
  moved to [ordi.one](https://ordi.one) (the `ordi-cloud` repository); it's no
  longer in this repository.

### v1.16.0

- CRM sales workspace: the Work queue (overdue / today / awaiting reply /
  nurture / no next action), separate leads until qualification, sales
  activities as first-class records, research JSON preview and import, lead →
  deal conversion that keeps the history
  ([PR #37](https://github.com/romirom11/ordi/pull/37)).
- Playbooks: message templates with variables and sequences of manual steps –
  they schedule the next action but send nothing; a morning work digest in the
  salesperson's time zone; reliable email delivery through a queue with
  retries ([PR #40](https://github.com/romirom11/ordi/pull/40)).
- MCP: a content calendar from ordi – `get_project_schema`, `list_tasks` by
  date window, `get_task` with the body and comments, `create_task` /
  `update_task` / `upsert_task` / `add_task_link`, optimistic locking by
  version and `externalKey` instead of duplicates
  ([PR #39](https://github.com/romirom11/ordi/pull/39)).

### v1.11.0

- The CRM module, a complete rework in two rounds
  ([PR #24](https://github.com/romirom11/ordi/pull/24),
  [PR #25](https://github.com/romirom11/ordi/pull/25)): inline editing of
  everything on the company and deal cards, files (S3), editable custom
  fields, Notion-style notes, creating/linking projects from the client card,
  honest tab titles, tooltips without truncation, DateField instead of
  native date inputs, decoding of HTML entities from agents.

### v1.10.0

- GitHub App: one-click app creation via a manifest, automatic webhook
  registration, repository sync on installation, JWT authorisation without an
  SDK ([PR #23](https://github.com/romirom11/ordi/pull/23), recovered
  from a forgotten branch).
- Fix: webhook signature verification is now real HMAC-SHA256 (it used to be
  sha256(secret+body) – GitHub signatures would never have passed).
- Fix: branches with a lowercase task key (as "Copy branch name" generates
  them) now link to tasks.

### v1.9.0

- Deal → project relation (`deals.project_id`, a real FK): filter chips on the
  kanban, a picker on the deal card, support in MCP
  ([PR #22](https://github.com/romirom11/ordi/pull/22)).
- Bulk selection in the client and task lists (shift ranges, bulk
  status/priority/delete) + tab dragging + a DnD fix on desktop
  ([PR #21](https://github.com/romirom11/ordi/pull/21)).
- CRM breadcrumbs following the app's pattern (no echo of the title),
  truncation of long names.
- This feature register.

### v1.8.0

- Deal page `/deals/:id`: stage, amounts, custom fields, notes, activity;
  full breadcrumbs in the CRM.
- MCP: the full CRM set – `create_company` / `create_contact` / `create_deal`,
  `list_contacts` / `list_deals` / `list_deal_stages`.
- MCP: custom fields – `create_custom_field` / `list_custom_fields` +
  `customFields` in the create tools.
- Multi-line text from agents keeps its structure (notes, comments,
  KB pages); `create_note` attaches to a contact or a deal.
- The dashboard activity feed is filtered by domain permissions; your own
  actions are always visible.
- Audit: notes and custom field definitions write activity records.

### v1.7.0

- MCP: `list_projects` / `list_companies` – agents can look up ids.
- Global search covers projects.
- MCP tool responses are scrubbed (secrets and internal fields don't reach
  the model's context).

### Earlier

See the [CHANGELOG](../CHANGELOG.md) – from v1.0.0 to v1.6.1: the all-in-one
container, OAuth for MCP clients, desktop (Tauri), finance with a ledger,
People/HR, KB, cycles, automations on the event bus.
