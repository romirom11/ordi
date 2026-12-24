# Working in this repository

This is the guide for every coding agent working on ordi: Claude Code reads it
through `CLAUDE.md`, Codex reads it directly.

## Safety

- Never kill processes by name or pattern (`pkill -f`, `pgrep | kill`, `killall`).
  Other projects' dev servers and databases run on the same machine. Stop only
  a PID you started, or a container you started, by its exact name.
- Never write to a live database or a Docker volume: not a dev database you
  did not create, not the production one, not a `db_data` volume. Reading is
  fine. Tests and experiments run against a throwaway Postgres of your own
  (see "How to verify").
- Never use port 5432 on a dev machine. It may be another project's database,
  and the test and e2e defaults point at it: the API test setup migrates the
  database it is given, and the e2e reset drops and recreates its database.

## Where things live

| Area | Code | Read first |
|---|---|---|
| Product contract | – | `docs/prd.md` |
| Engineering decisions | – | `docs/architecture-decisions.md` |
| API (Hono, one modular monolith) | `apps/api/src`: `domains/<domain>/` (agents, core, crm, finance, integrations, kb, people, projects, public, secrets, suggestions, time), `core/` (auth, RBAC, access, events), `lib/`, `workers/` | `apps/api/AGENT_DOMAIN_GUIDE.md` |
| API tests | `apps/api/src/test/*.test.ts` | `CONTRIBUTING.md`, "How to verify" below |
| AI agent employees | `apps/api/src/domains/agents/` (`prompt.ts` builds the brief, `runtime/` holds the Claude Code and Codex adapters), `apps/api/src/agent-worker.ts` | `docs/plans/2026-09-05-001-feature-ai-agent-employees-plan.md` |
| MCP server | `packages/mcp/src` (`server.ts` registers the tools), mounted by `apps/api/src/domains/core/mcp.routes.ts`; tool titles and kinds in `packages/shared/src/mcp-tools.ts` | – |
| Web app (React 19, Vite) | `apps/web/src`: `pages/`, `components/`, `lib/`; Playwright tests in `apps/web/e2e/` | `apps/web/WEB_PAGES_GUIDE.md`, `CONTRIBUTING.md` (frontend conventions) |
| Desktop (Tauri 2 around the web build) | `apps/desktop/src-tauri`, `apps/web/src/lib/desktop.ts` | `docs/desktop.md` |
| Database (Drizzle, Postgres 16) | `packages/db/src/schema/`, migrations in `packages/db/drizzle/` | `CONTRIBUTING.md` (migrations are additive) |
| Shared types, Zod schemas, permissions | `packages/shared/src` | – |
| Deployment and the Docker image | `docker/Dockerfile.api`, `docker-compose*.yml` | `docs/deployment.md` |
| Backups, restore, monitoring | `scripts/backup-base.sh` | `docs/operations.md` |
| Feature register and plans | – | `docs/features.md`, `docs/plans/` |
| CI | `.github/workflows/` | – |

## Language

Write all documentation in English: READMEs, everything under `docs/`, the
changelog, release notes, plans, code comments, commit messages and PR
descriptions. This holds even when the conversation is in another language.
Ukrainian appears only as literal data, such as a quoted UI string from the
Ukrainian locale or a Cyrillic example name.

## Branches

Name every branch you push `<type>/<what-it-does>`, in kebab-case, from the
list the repository already uses:

- `feature/` – new behaviour or a change in how something is deployed
  (`feature/agent-worker-own-container`, `feature/ord-31-add-crm-leads-export`)
- `fix/` – a bug fix (`fix/minio-images-quay`)
- `docs/` – documentation only (`docs/readme-features-catch-up`)

Put the task key first when there is one (`feature/ord-31-...`). The rest
says what the change does, not what part of the code it touches.

The session may hand you an auto-generated branch such as
`claude/compassionate-albattani-3li0ml`. Never push work under that name:
rename the branch (`git branch -m <type>/<what-it-does>`) before the first
push. Pushing to a branch of your own naming is the expected way to work
here, not a deviation to ask about.

The release PR is the one exception: release-please opens it from its own
branch, `release-please--branches--master`. Do not create release branches
by hand.

## PR titles and releases

PRs are squash-merged, so the PR title becomes the commit on master and
release-please turns it into the line users read in the CHANGELOG and the
GitHub release. Write every PR title as a conventional commit, followed by
a sentence a user understands:

- `feat: Milestones open in a side panel` – new or changed behaviour
  (minor release)
- `fix: The public intake form submits again` – a bug fix (patch release)
- `perf: …`, `revert: …` – also listed in the release
- `docs: …`, `refactor: …`, `test: …`, `build: …`, `ci: …`, `chore: …` –
  not listed in the release

The `PR title` check fails a PR whose title does not follow this. Leave
task keys (`ORD-31`) out of the title: they are internal, and the title
becomes the release line users read. Put the key in the branch name and the
PR description instead. One PR is one change: a title that needs "and" to describe it is usually two
PRs, and each gets its own line in the release.

**A change that breaks an install or an API** gets a `!`
(`feat!: Refuse a public encryption key in production`) and, in the PR
description, a block telling self-hosters what to do. release-please reads
it in place of the title, so repeat the title in it:

```
BEGIN_COMMIT_OVERRIDE
feat!: Refuse a public encryption key in production

BREAKING CHANGE: set ENCRYPTION_KEY before upgrading, or the api will not
start. See docs/deployment.md §3c.
END_COMMIT_OVERRIDE
```

The same block fixes the release line of a PR that is already merged: edit
its description, and the next release-please run uses the new text.

Write the two marker words only to open and close such a block. release-please
treats everything after the opening marker as the commit message, even with no
closing marker, so a description that merely mentions it loses its release
line. Call it "the commit-override block" in prose.

**Do not edit by hand** the `version` fields, `.release-please-manifest.json`
or `CHANGELOG.md`: release-please writes them in the release PR. A release
happens when someone merges that PR.

## How to verify

Run only the checks your change touches, not the whole suite by habit:

- Types: `pnpm --filter <package> typecheck`.
- Web: `pnpm check:query-shapes` when you add or change a query hook;
  `pnpm check:desktop-safe` when you touch browser APIs.
- `packages/shared` and `packages/mcp` tests need no database:
  `pnpm --filter @ordi/mcp test`.
- Documentation-only changes need no checks; CI skips them too.

The API tests need a database of their own. Start a throwaway Postgres on a
free port in the 554xx range, give the container a name you will recognise,
and run vitest inside `apps/api`:

```bash
lsof -nP -iTCP:55460 -sTCP:LISTEN   # empty means the port is free
docker run -d --rm --name ordi-<task>-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=ordi_test \
  -p 127.0.0.1:55460:5432 postgres:16-alpine
cd apps/api
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55460/ordi_test \
  npx vitest run src/test/<file>.test.ts
docker stop ordi-<task>-pg            # only the container you started
```

`pnpm test` passes `TEST_DATABASE_URL` through turbo as well. Without it the
API tests refuse to start; they never fall back to port 5432. The e2e suite
takes `E2E_DATABASE_URL` the same way.

## Model-facing text

Some text is read by a model, not a person: the agent brief and rules in
`apps/api/src/domains/agents/prompt.ts`, the MCP tool descriptions in
`packages/mcp/src`, and the tool list in `packages/shared/src/mcp-tools.ts`.
A change there changes how agents behave, so it ships with proof:

- **A behavioural fix** (the model should now do or stop doing something)
  ships with an eval case in `evals/mcp-tool-use` that reproduces the problem,
  plus a control case of ordinary work that must keep passing.
- **A metadata or editorial change** (a title, a kind, wording that should not
  change behaviour) is covered by deterministic tests, such as
  `packages/mcp/src/annotations.test.ts`.
- **A change to the brief** is tested through the production builder,
  `buildTaskBrief` in `prompt.ts`, not a copy of its text (see
  `apps/api/src/test/agents-workspace.test.ts`).
