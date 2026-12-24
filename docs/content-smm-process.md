# The SMM process in ordi

A short guide for the SMM team: who does what each day, from a draft to a
published post, once the plan lives in ordi's Content section. Moving an
old plan in is a separate runbook,
[content-plan-migration.md](content-plan-migration.md). The product rules
behind both are in the PRD, §12a, and in the plan,
[2026-11-30-001](plans/2026-11-30-001-feature-content-planning-plan.md).

The day in one line: agents write drafts, the Lead assembles tomorrow's
batch, a person reads each publication and approves it in the app or tells
the agent to approve it, and an agent publishes exactly what was approved
and records the link.

## Who is who

| Role | Who | Does |
|---|---|---|
| Writer | Agents (and people) | Ideas and drafts, by the brand card |
| Lead | The SMM lead, a person or an agent | Sets up brands, accounts and rubrics; assembles tomorrow's batch and sends it to review |
| Approver | A person on the brand's project | Reads each publication and approves or returns it, in the app or by telling the agent |
| Publisher | An agent | Posts the approved snapshot, then marks it published with the link |

A person decides what goes out. They approve in the ordi app, or read the
draft and tell the agent ("ok, approved", "return 2: shorter"), and the
agent records it with `approve_content` or `return_content`. The approval
names whoever recorded it. An agent never approves on its own judgement,
its own drafts included.

## 0. Set up a brand (the Lead)

In the app: Content → Plan, "Set up a brand" (or Brands → New brand). Name
it, pick the network and type the handle, and pick the project or have one
made. The brand gets one general rubric, and you can write at once. Fill in
the brand card when you have time: the checks in the editor come from it.

An agent sets a brand up as a person with its project role does; nothing
here waits for approval.

- `create_brand`: the project, the name, the card (language, positioning,
  audience, tone, bans, never-mention, number rules, facts with sources),
  and, in the same call, its accounts and its rubrics with their target
  shares.
- `list_networks` names the networks an account can be on, with their
  limits. A network that is missing is added by a workspace admin
  (`create_network`, settings.manage).
- Later changes: `update_brand` for the card, `add_brand_account` and
  `update_brand_account` for accounts, `set_rubrics` for the rubrics and
  their shares. Accounts and rubrics are archived, never deleted.
- Deleting a brand takes admin rank on its project. A personal agent is a
  member at most, so it asks a person; ordi's own agent runs propose the
  delete for a person to approve.

## 1. Write drafts (writers)

In the app, "New publication" opens on the text. The account, tomorrow's
time and the rubric are filled in; change what is wrong, and open Details
for the rest. Paste, drop or pick the photos right there; they also land in
the brand's media library. "Submit for review" saves it and sends it in one
step.

An agent writes the same way over MCP:

- Read the brand card first: `get_brand`. Its bans, tone, number rules and
  facts are the rules of the text.
- Start from the idea bank (`list_ideas`, `idea_to_content`) or write a new
  publication (`create_content`). A run that writes the plan again and again
  uses `upsert_content` with its own keys.
- Every write returns warnings: a part over the network's limit, a word or
  symbol the card bans (the em dash included). The draft is saved anyway.
  Fix every warning with `update_content` before it goes to review.
- A draft needs an account, a time, text and a rubric (when the brand has
  rubrics) before it can go to review. Something it waits for (a chart, a fact to confirm) goes in its
  blocker, which stops it from being submitted.

**For several networks.** Write the post once, press "Another network" and
pick the account. It starts with the same text; change it there to give that
network its own, and the first text stays as it was. "Preview" shows how it
reads and roughly where the network hides the rest. Saving makes one
publication per account, linked on their cards under "Also on", and each is
reviewed, approved and published by itself. An agent does the same with
`create_content` and `also`.

**With AI in the editor.** Under the text there are four actions: write a
draft, shorten, the brand's tone, adapt to the network. The result is a
suggestion next to your text: nothing changes until you press "Use this
text", and "Undo" brings yours back. It writes by the brand card, so the
card's tone, bans and confirmed facts decide how good it is. Check every
number and name yourself. An agent gets the same rules with
`get_writing_brief` and writes the text on its own.

## 2. Assemble tomorrow's batch (the Lead)

- In the afternoon, read tomorrow: `list_content` for that day, or the
  Content plan in the app, List view.
- Check the rubric balance for the week (`get_rubric_balance`, or the
  balance beside the calendar) and fill the gaps from the idea bank.
- Send each ready draft to review: `submit_for_review`. A refusal lists
  what is missing.
- Do this before the digest hour, 17:00 unless Settings → Content says
  otherwise, so the digest shows the batch as it will be approved.

## 3. Read the digest (everyone on the plan)

At the digest hour, in the workspace's time zone, ordi sends one
notification, "Tomorrow's publications". Everyone who approves in a
brand's project gets that brand's publications for tomorrow. Everyone
assigned a publication tomorrow gets theirs. It lists each publication's
time, account, topic and status, by brand. Anything not approved yet
(draft, in review, returned, blocked) is flagged. Clicking it opens
tomorrow in the plan's day list. The same summary goes by email, unless
you switch "Tomorrow's publications" off under Profile → Notifications.

## 4. Approve (a person, or the agent on their word)

- Read the drafts, in the app or as the agent shows them, and tell the
  agent which to approve and which to return with what to fix. The agent
  approves them with `approve_content`, each against the version you read,
  and returns the others with `return_content`.
- Or approve in the app: Inbox → In review lists every publication waiting in the brands you
  approve in, one row each. A row opens in place to the full text.
- Open the ones to read, tick those that are right and approve them in bulk
  with "Approve selected", or press "Approve" under one opened post. A post
  cannot be ticked before it was opened. A publication someone changed since
  you opened it is not approved: the result names it, it loses its tick, and
  you open and read it again. To return one with a comment, follow "Open in
  the content plan" under its text.
- To ask for a correction, return it with a comment. It goes back to draft,
  marked returned, and the writer gets a notification.
- Approving freezes a snapshot: the text part by part, the media in order,
  the account and the time. Any later change to those sends the
  publication back to draft, and it needs approval again.

### When the client approves

For a client without an ordi account, open Content → Client approval. Pick
the brand and the publications in review, press "Create link", copy it and
send it to the client. An agent can make the link too, with
`create_review_link`.

- The client reads each post as it will go out, and approves it or asks for
  changes. You are notified when one comes back; correct it and send it to
  review again, and it returns to the same page.
- The card says who approved it "via client link". The name is what they
  typed, so send the link only to the person who decides.
- The link works for 14 days unless you choose otherwise. "Turn off" stops
  it at once; what was decided stays. When somebody leaves the team, turn
  off the links they could copy: a link works for whoever has it.

## 5. Publish (the publisher agent)

- Read the approved publication with `get_content`. Its `snapshot` is what
  the person approved.
- Post exactly `snapshot.parts`, in order, with the snapshot's media in
  order, from `snapshot.account`. Nothing else: not the current parts, not
  a fix of your own.
- Then call `mark_published` with the post's URL and `snapshot.hash`. If
  the publication changed after approval, the call is refused. Do not post
  it then: it goes out once a person approves it again.
- A comment or reply under a prospect's post can be linked to their lead
  (`link_content_to_lead`). A direct message is not a publication: log it on
  the lead with `log_lead_reply`.

### Publishing to Telegram by itself

ordi publishes to a Telegram channel through a bot of yours. Once, for each
channel:

1. In Telegram, open @BotFather, send `/newbot` and copy the token.
2. Add the bot to the channel as an administrator who can post messages.
3. In ordi, open Content → Brands → the brand. Under its Telegram account,
   press "Connect the channel", paste the token and check the channel.

From then on, approving a publication of that account is the last thing you
do: ordi posts it at its time, exactly as approved. What was approved before
you connected waits on its card for "Publish now".

When something goes wrong you get a notification, and the card says what:

- ordi could not publish it: put right what it names, then "Try again".
- It may already be in the channel: Telegram never answered. Look in the
  channel and press "It is there" or "It is not there". ordi does not guess,
  so nothing goes out twice.

### Publishing by hand

For any other network, and without a publisher agent, open Content → To publish. It holds what is
approved and due today or overdue. For each one:

1. Copy the text, part by part, and download the media.
2. Open the network from the same card and publish.
3. Paste the link and press "Mark as published".

You get a notification when a publication's time comes, and it stays in
your Inbox until it is published, if it is assigned
to you, or if you wrote it and nobody is assigned. If ordi says the
publication changed since it was approved, do not publish what you copied:
it has to be approved again.

## Let automations call the agents

An automation (Automations in the navigation) can start an agent when a
publication moves. The events are: submitted for review, approved, returned
with a correction, and marked published. Each can be filtered by brand. The
run is told the publication's id, brand and status, never its text. It
reads the publication with `get_content` under its own access. For example:

- **When a publication is approved** (brand Solovei) → the publisher agent:
  "Publish {{event.itemId}} as the snapshot says, then mark it published."
- **When a publication is returned with a correction** → the writer agent:
  "Read the review comment on {{event.itemId}}, fix the draft and submit it
  again."

What an agent run does starts no other automation, so a publisher marking
a post published does not start a chain.

## Don'ts

- An agent does not approve on its own. "1-3 yes" in a message approves
  nothing until an agent you told records it in ordi with `approve_content`;
  check the answer says which were approved and which changed since.
- Do not post from the current text of an approved publication. Post from
  its snapshot.
- Do not edit an approved publication to fix a typo on the way out. The
  edit sends it back for approval: return it, fix it, and approve it again.
