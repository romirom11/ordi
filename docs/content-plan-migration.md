# Moving an existing content plan into ordi

A runbook for the SMM Lead, a person or an agent, who moves a content plan
kept in a spreadsheet or a static `content-plan.html` into ordi's Content
section. The plan is the content planning plan,
[2026-11-30-001](plans/2026-11-30-001-feature-content-planning-plan.md); this
runbook covers its migration point (units U1-U4).

Once the plan is in, the team works it day to day as
[content-smm-process.md](content-smm-process.md) describes: drafts, tomorrow's
batch, approval, publishing.

The order matters: brands, then accounts and rubrics, then the
publications, each with its own key, then a check. Steps 1-3 are a
person's work in the app. Steps 4-6 can be an agent's, through ordi's MCP
tools.

## What carries over, and what does not

| In the old plan | In ordi |
|---|---|
| A brand's rules (language, tone, bans, facts) | The brand card, edited by a person (Content → Brands) |
| A network and its account | An account of the brand, on a network from Settings → Content networks |
| A rubric with its target share | A rubric of the brand |
| A row: date, time, account, topic, text, rubric, sources, target post | A publication, written with `upsert_content` under a key of your own |
| A thread's numbered tweets | One publication of type `thread`, one part per tweet |
| "1-3 yes" in chat | A person's approval, recorded in ordi: in the app, or by the agent they told (`approve_content`) |
| Rows already published | Not imported: they stay in the old plan as the archive |

A publication can only become `published` after it is approved in ordi,
so history cannot be replayed into it. Import what has not gone out yet.
A row that was approved in chat but not yet posted comes in as a draft
and is approved again: by a person in the app, or by the agent once the
person tells it to.

## 1. Networks (once per workspace)

Settings → Content networks, or `list_networks` from MCP. X (280 characters a part), LinkedIn (3,000),
Instagram (2,200) and Telegram (4,096) are already there. Check the limits
against what the team counts, and add any other network the plan uses
(`create_network` takes settings.manage). The editor and the MCP tools
check each part's length against these limits.

## 2. Brands (the Lead, a person or an agent)

One per brand in the plan: Content → Brands → New brand, or `create_brand`
from MCP, which takes the card, the accounts and the rubrics in one call. Each brand belongs
to a project, and the project decides who sees its publications: a client's
brand goes in the client's project, a personal brand in a private project.

Fill in the card before anything is imported. Writers, people and agents,
read it before they write, and the text checks use it:

- language, positioning, audience and tone;
- banned topics, banned words, and banned symbols: add the em dash `—`
  here if the brand avoids it;
- never-mention, number rules;
- facts, each with its source, marked confirmed only when it is.

An agent sets a brand up as a person with its project role does: it
needs member rank on the project, and nothing it does here waits for
approval. Later changes to the card go through `update_brand`.

## 3. Accounts and rubrics (the Lead, a person or an agent)

On each brand's card, or from MCP (`add_brand_account`,
`update_brand_account`, `set_rubrics`):

- **Accounts**: one per handle or page the brand posts from. Write the
  handle as people know it (`@lumen_studio`, `Lumen Studio`); the MCP tools
  find an account by it, with or without the `@`.
- **Rubrics**: the plan's rubrics with their target share. Every
  publication needs one before it goes to review.

Then check them from MCP: `list_brands`, then `get_brand` for each brand.
Every account and rubric the old plan uses should be listed, spelled the way
you will name them in step 5.

## 4. Choose the keys

Every publication gets a key of your own, unique within its brand, which
`upsert_content` finds it by. Running the import again with the same keys
updates the same publications and never files a second one. Decide the
scheme once and keep it, for example:

```
<brand>-<YYYY-MM-DD>-<network>[-<n>]
lumen-2026-12-03-x
lumen-2026-12-03-x-2        (a second X post that day)
lumen-2026-12-05-linkedin
```

Keep the scheme in the old plan, in a column, so a later generation run uses
the same keys.

## 5. Import the publications (an agent or a person, through MCP)

One `upsert_content` call per row:

```json
{
  "brand": "Lumen Studio",
  "key": "lumen-2026-12-03-x",
  "account": "@lumen_studio",
  "type": "thread",
  "publishAt": "2026-12-03T10:00",
  "timezone": "Europe/Kyiv",
  "rubric": "Cases",
  "topic": "Halving a booking site's load time",
  "parts": ["1/ …", "2/ …", "3/ …"],
  "sources": ["https://example.test/case"],
  "status": "draft"
}
```

- `publishAt` without an offset is read in `timezone`. Give the time as the
  plan states it, in the brand's zone.
- `type`: `post`, `thread`, `repost`, `quote`, `comment` or `reply_batch`.
  A `comment` or `reply_batch` needs `targetUrl`, the post it answers.
- `parts`: the text as it will be posted, one string per part. Keep the
  plan's own numbering (`1/`, `2/`) if the brand uses it.
- `status`: `idea` for rows that are only an idea, `draft` (the default) for
  rows with text. It applies only when the publication is created.
- A row with a blocker: after the upsert, set it with `update_content`
  (`blocker`). Submitting is refused while it is set.
- `mediaNote` says what media is still needed. Media files come with the
  media library (U6).

Each call answers with what it did: `created`, `updated` or `unchanged`. It
also returns the text-check warnings: parts over the network's limit, and
words or symbols the brand card bans. The publication is saved anyway. Fix
the warnings with `update_content` before it goes to review.

**Running it again is safe.** A row that has not changed writes nothing. A
row whose publication someone changed in ordi since the last import is
refused, and the refusal says so. The same goes for a publication a person
has in review or has approved. Read it with `get_content` and merge your
change with `update_content`, or leave it as it is. Pass `force` only when
the plan must win over that edit. On an agent run that asks before
irreversible actions, a forced call waits for a person's approval.

Do not use `create_content` for the import: it sets no key, so a second run
would file every row again.

## 6. Check

1. `list_content` for the whole period, per brand, with `undated: true` so
   rows without a time show up too. Every row carries its key. Compare:
   - the number of publications per brand, account and week with the old plan;
   - that every row of the old plan has its key in ordi, once;
   - that no publication has a key outside the scheme.
2. `get_content` for a sample of rows, threads included. Check that the
   parts, time and rubric match and that no warnings are left.
3. Look at the calendar in the app (Content) with a person from the team:
   brand colours, times, nothing on the wrong day.
4. Submit tomorrow's batch with `submit_for_review`. A person reads it and
   approves it in ordi, one at a time or in bulk, or tells the agent to
   (`approve_content`), and the publisher agent takes it from
   there: it posts exactly the approved snapshot from `get_content`, then
   calls `mark_published` with the URL and the snapshot's hash.

## 7. Cut over

When the check passes, stop editing the old plan: from here on the plan
lives in ordi, and the team follows
[the SMM process](content-smm-process.md). Keep the old file read-only as the archive of what went out
before the move. A generation run that writes more of the plan uses
`upsert_content` with the same key scheme.

## When a call is refused

| The tool says | What it means | What to do |
|---|---|---|
| `No active account "…"` | The handle is not one of the brand's accounts, or it is archived | Check the spelling against `get_brand`; a person adds the account |
| `… has no rubric "…"` | The rubric is not on the brand, or archived | Use a rubric `get_brand` lists; a person adds it |
| `More than one account is "…"` | Two brands share the handle | Pass `brand` |
| `… was changed in ordi since it was last written by upsert` | Someone edited it after the last import | `get_content`, then merge with `update_content`, or `force` |
| `… was not written by upsert` | It has this key but was made another way | Same as above |
| `… is in review` / `… is approved` | A person has it | Leave it, or `force` if the plan must win (an approved one goes back to draft) |
| `[not ready] … not ready for review: …` | `submit_for_review` found what is missing | Add what it lists (rubric, time, text, target link) or clear the blocker |
| `[conflict] The publication changed after you read it` | Someone changed it meanwhile | Read it again with `get_content` and re-apply |
