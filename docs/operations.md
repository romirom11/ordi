# ordi – Operations runbook

Covers backup/restore with formal RPO/RTO targets (PRD §19.2), deployment, and
monitoring. Written for a solo operator on Dokploy + Docker.

## 1. Targets (mandatory)

| Metric | Target | Mechanism |
|---|---|---|
| **RPO** (max data loss) | ≤ 5 minutes | Continuous WAL archiving to S3 + periodic base backups (PITR) |
| **RTO** (max time to recover) | ≤ 1 hour | Rehearsed restore runbook (below), measured quarterly |
| Attachments RPO | ~0 (replication lag) | S3 bucket versioning + cross-region replication |

A plain nightly dump does NOT meet the RPO – WAL archiving is required.

## 2. Postgres PITR setup

Use [WAL-G](https://github.com/wal-g/wal-g) (or `wal-e`/`pgbackrest`) against the
same S3-compatible storage as attachments (separate bucket/prefix).

`postgresql.conf` (in the db container/volume):

```conf
wal_level = replica
archive_mode = on
archive_timeout = 60            # force a WAL segment at least every 60s → RPO ≤ ~1-2 min
archive_command = 'wal-g wal-push %p'
```

WAL-G env (db container):

```bash
WALG_S3_PREFIX=s3://ordi-backups/pg
AWS_ENDPOINT=...          # MinIO/R2 endpoint
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
```

Base backup – run daily via cron (see `scripts/backup-base.sh`):

```bash
wal-g backup-push "$PGDATA"
wal-g delete retain FULL 14 --confirm   # keep 14 daily bases
```

The `events`, `processed_events`, dead-letter, `email_deliveries` and
`sales_digest_runs` tables live in the same DB. An event, queued email or digest
claim committed before a crash therefore remains inside the same PITR perimeter;
no separate queue backup is needed (the pg-boss schema `pgboss` is covered too).
Outbox consumers and enqueue operations are idempotent. SMTP itself is
at-least-once: a crash after provider acceptance but before the row is marked
`sent` can produce a duplicate retry.

## 3. Restore procedure (rehearse quarterly, measure RTO)

1. **Provision** a fresh Postgres 16 instance (empty volume).
2. **Fetch base**: `wal-g backup-fetch "$PGDATA" LATEST`.
3. **Configure recovery** (`postgresql.conf` additions):
   ```conf
   restore_command = 'wal-g wal-fetch %f %p'
   recovery_target_time = '2026-07-24 12:34:56+00'   # or omit for end-of-WAL
   ```
   and create `recovery.signal` in `$PGDATA`.
4. **Start** Postgres; watch logs until `recovery stopping before commit …` /
   `database system is ready`.
5. **Attachments**: point `S3_*` env at the replica bucket (or restore versioned
   objects). Attachment rows in the DB reference stable `file_key`s, so no
   re-linking is needed.
6. **Switch traffic**: update `DATABASE_URL` on the API service, redeploy,
   verify `/readyz`, run one smoke flow (login → open a project → open an
   invoice PDF).
   Three things act on the outside world on their own: emails; when a brand
   is connected to a Telegram channel, its approved publications; and the
   assistant's Telegram bot. Start a rehearsal copy with
   `WORKERS_ENABLED=false`, or it publishes beside the real one and reads the
   same bot: some messages then reach only the copy, which answers them from
   old data and changes only itself, while Settings → Agents → Messengers on
   the real one says that another program reads the bot. In webhook mode the
   messages go to `API_URL` as it was set; do not save the Messengers card on
   the copy, or they go there. Slack sends its messages to the real ordi only,
   but a copy with workers on also sends the suggestions and answers that wait
   in its data. After a real restore to an earlier moment, start the same way
   and check Content → To publish: what went out after that moment shows as
   not sent, so mark it published before you turn the workers back on.
7. **Record** the measured wall-clock time in this file's log below. If it
   exceeds 1 hour, treat as a release blocker and fix the bottleneck.

| Date | Operator | Measured RTO | Notes |
|---|---|---|---|
| _fill on each rehearsal_ | | | |

## 4. Deployment

- Migrations are **additive** and run as a separate step before switching
  traffic: the API container entrypoint runs `pnpm --filter @ordi/db migrate`
  first; on Dokploy use a pre-deploy command with the same call.
- Health: `GET /healthz` (liveness), `GET /readyz` (DB reachable). Wire both
  into Dokploy health checks and OneUptime monitors.
- Rollback: previous image + the additive schema keeps working (no destructive
  DDL is ever generated; see docs/architecture-decisions.md §3).

## 5. Monitoring & alerts (OneUptime or similar)

Alert on:
- `/healthz` or `/readyz` failing (1-minute interval).
- **Dead-letter depth**: `SELECT count(*) FROM dead_letter_events WHERE attempts >= 5 AND replayed_at IS NULL;` > 0 for 15 min.
- **WAL archiving lag**: `SELECT last_archived_time FROM pg_stat_archiver;` older than 10 minutes.
- **Outbox lag**: `SELECT count(*) FROM events WHERE published_at IS NULL AND occurred_at < now() - interval '5 minutes';` > 0.
- **Email dead letters**: `SELECT count(*) FROM email_deliveries WHERE status = 'dead';` > 0 for 15 min.
  A row with status `canceled` is a payment reminder held back because it was
  no longer true; `last_error` says why. It needs no attention.
- **Email queue lag**: `SELECT count(*) FROM email_deliveries WHERE status = 'pending' AND next_attempt_at < now() - interval '5 minutes';` grows for 15 min.
- **Stale email claims**: `SELECT count(*) FROM email_deliveries WHERE status = 'sending' AND updated_at < now() - interval '5 minutes';` > 0 across two checks. The worker should reclaim these automatically.
- **Sales digest scheduler**: `SELECT max(created_at) FROM sales_digest_runs;` is older than 30 hours while active human users with `crm.read` exist. The ledger records empty mornings, so no row usually means the scheduler did not run.
- Disk usage on the DB volume > 80%.

Errors: set `SENTRY_DSN` (API) and `VITE_SENTRY_DSN` (web build) – the built-in
lightweight reporter posts exceptions to Sentry without extra dependencies.
Logs are pino JSON on stdout with `request_id` – ship via Dokploy log driver.
Alert specifically on repeated `email delivery tick failed`, `email delivery
dead-lettered`, `sales digest failed` and `initial sales digest failed` messages.

## 6. Agent runs

The agent worker is its own container in both compose files (the
`agent-worker` service; docs/deployment.md §3b). It has no database: it
claims runs, writes its log and reports through `/api/v1/agent-worker/*`
with `AGENT_WORKER_SECRET`, and the API does everything that touches a row or
a secret. The API's own in-process worker (`AGENT_WORKER_ENABLED`) is off in
compose and exists for `pnpm dev` and single-container installs. Everything
below about runs, sessions and the volume applies to whichever container runs
the worker.

**Disk.** Every run gets a fresh clone under
`/data/agent-work/tasks/<taskId>/agents/<agentUserId>/checkout`, deleted when
the run finishes, fails or is cancelled. Next to it,
`tasks/<taskId>/agents/<agentUserId>/harness` is the runtime's own home
(`HOME` / `CLAUDE_CONFIG_DIR` of the Claude Code process) with the session
transcripts; it stays, because a follow-up comment or a Retry resumes that
session. Both are per agent: two agents on one task never share a checkout
or a session. The worker prunes an agent's directories on a task once the
database says that agent's last run there is 30 days old and none is active,
never while a run of that worker holds them, and never with a checkout that
holds unpushed work. A task's directory goes only once it is empty.

Directories from before this layout (`tasks/<taskId>/checkout` and
`tasks/<taskId>/harness`) are no longer used: no run reads, reuses or deletes
them. When the old checkout holds commits that are not on origin, every run
on the task says so in its log ("The old shared checkout at … has commits not
on origin; recover them by hand"). The worker deletes the old harness, and
the old checkout if it holds no unpushed work, once the task has had no run
for 30 days.

Size the volume for the *peak*: `AGENT_WORKER_CONCURRENCY` × repository size
(× replicas, if more than one container claims runs), plus headroom for build
output the agent produces inside the checkout; transcripts are megabytes per
task. A container that died mid-run leaves a checkout behind; the agent's next
run of the task clones afresh next to it. Deleting a `harness` directory is
safe: the next run logs "Session … is not on this worker" and starts a fresh
session on the task's branch instead of failing. Workers on different hosts
must share the volume for the same reason.

**Before deleting a checkout by hand.** A checkout, per agent or the old
shared one, may hold the only copy of an agent's work: a run whose push was
refused keeps its commits there. Delete one only when its agent has no
`running` run on the task and both of these print nothing:

```sh
cd /data/agent-work/tasks/<taskId>/agents/<agentUserId>/checkout   # or tasks/<taskId>/checkout
git log --branches --not --remotes --oneline   # commits on no remote
git status --porcelain && git stash list       # uncommitted or stashed changes
```

If either prints something, recover it first: push the branch from there
(`git push origin <branch>`, with a token that can write), or save everything
the remote lacks to a file with `git bundle create /tmp/recovered.bundle
--branches --not --remotes` and take it from the volume.

**What gets committed.** When a run ends (done, or stopped early), the worker
stages tracked edits (`git add -u`) and new files that pass a junk filter –
never `node_modules/`, `dist/`, `build/`, `coverage/`, `.env*`, logs or
caches, and never more than 500 untracked files at once (the API log lists
what was left out). The push uses a freshly minted installation token, so a
run longer than the token's hour still pushes. If git cannot count the
commits ahead of the default branch (a renamed default branch, shallow
history), the branch is pushed anyway rather than reported as "nothing to
push".

**Refused pushes.** A push refused by the provider (403: a GitHub App
installation whose owner has not accepted the write permissions yet, or a
token without repo write) fails the run with the cause in the error and the
task comment, and the checkout is kept under
`tasks/<taskId>/agents/<agentUserId>/checkout`. The agent's next run of the
task continues in that checkout when it holds commits no remote has, so
nothing is redone after the access is fixed. Two kinds of runs do not: one
sent to fix a review, which starts from what the forge has, and one without a
project secret that an earlier run there had, since it could not tell the
value in the commits. The checkout is then moved to
`tasks/<taskId>/agents/<agentUserId>/kept/<time>`, and the run's log says so.
A later run that holds the secrets brings it back if the branch has not moved
on; otherwise recover it by hand as above. Nothing deletes it while it holds
unpushed work. Checkouts left from before this rule carry no note of their
secrets and are moved aside once. Git errors are
redacted before they are stored: the `http.extraheader` value never reaches
the log.

**Runs and tasks.** One active run per task *and agent*: two agents assigned
to one task each get their own run, checkout and session. The agent that
comes second to a task (another agent already has runs there) names a new
branch with its own handle at the end (`feature/ord-12-fix-login-ada-k3x9p2`),
so the two agents never push to one branch or one pull request. A task in a done or cancelled status gets
no run, whoever assigns or comments; a task closed while the agent works is
left closed (the run still comments and pushes). A comment written while the
run was queued is picked up as a follow-up when the run ends, and comments by
other agents never trigger a run. An agent's own run token cannot cancel or
retry runs.

**Sessions.** `agent_runs.session_id` is the Claude Code session of the last
run; a run queued from a comment or a Retry carries it and the runtime resumes
the conversation. The transcript lives only on the worker's volume, so a
rebuilt volume, a different host or the 30-day prune all lead to the fresh
start described above – the branch and the task comments carry the state, the
transcript only saves the agent re-reading them.

**Worker liveness.** Workers write a heartbeat to `agent_workers` every 15s
(id, concurrency, in-flight runs, whether the Claude runtime resolved, version).
Settings → Agents lists them and greys out anything not seen for ~35s.

```sql
SELECT id, last_seen_at, running, concurrency, runtime_available
FROM agent_workers ORDER BY last_seen_at DESC;
```

`runtime_available = false` means the process imported the Agent SDK and did
not find its bundled binary – the image is wrong, not the credential.

**Stale runs.** A run whose worker vanishes is re-queued: rows in `claimed` or
`running` untouched for 3 minutes go back to `queued`, and after 3 attempts the
run is failed with "the worker running this run stopped responding". The
per-run API token is revoked on every one of those transitions, so a lost
worker cannot keep writing as the agent.

**Event log growth.** `agent_run_events` is one row per SDK message, tool call
and connector call, so a long run is a few hundred rows. It is the live log on
the task page and the audit trail of what the agent did, so it is not pruned
automatically; if it becomes the largest table, delete events for finished runs
older than the retention you want (the run row itself keeps the summary). Known
secret values are scrubbed out of every payload before it is stored – provider
credentials, connector headers, OAuth tokens – so the log is safe to read and
to ship to a log collector.

**Runs stuck in `queued`.** In order of likelihood:

- no worker: `agent_workers` empty or stale (`AGENT_WORKER_ENABLED=0`
  everywhere, or the container is down; a separate worker whose heartbeat
  fails logs `agent worker heartbeat failed` with the API's answer – a 401 is
  a secret that differs between the two services, a 503 an API without one);
- no usable credential: the workspace Claude credential is missing, revoked or
  expired – the agent shows "credential required" and dispatch is skipped;
- the agent is not a member of the task's project, or is disabled;
- per-agent `concurrency` or `AGENT_WORKER_CONCURRENCY` is already saturated by
  other runs (check `running` in the heartbeat).

A run that nobody claims within ten minutes notifies the task author, so a
silent queue is normally reported before anyone reads this file.

**Connectors in `needs_auth`.** An OAuth connector whose refresh failed (token
revoked upstream, or the provider rotated the client) is excluded from new runs
and shows "Re-authorize" on its card; runs continue with the remaining
connectors rather than failing. The fix is a human clicking through consent
again, which needs the public callback URL to be reachable (deployment.md §3b).

## 7. Secrets

All secrets come exclusively from env (PRD §19.1): `AUTH_SECRET`,
`ENCRYPTION_KEY` (32-byte hex, AES-256-GCM for every stored credential), `DATABASE_URL`,
`SMTP_URL`, `S3_*`. The key is never stored in the DB. Rotate it without
reconnecting anything: set the new key as `ENCRYPTION_KEY` and the old one as
`ENCRYPTION_KEY_PREVIOUS`, restart, then run
`pnpm --filter @ordi/api exec tsx src/rotate-encryption-key.ts`, which
re-encrypts every stored credential (git and Slack connections, SMTP and
mailbox passwords, the GitHub App key, the workspace Claude credential, MCP
connector secrets). Details in deployment.md §3c.

## 8. Sensitive-audit retention (PRD §14.4)

`workspace_settings.sensitive_audit_retention_months` (default 24). Purge job
(manual or cron):

```sql
UPDATE activity_log SET diff = '{}'::jsonb
WHERE sensitivity = 'sensitive'
  AND created_at < now() - (SELECT sensitive_audit_retention_months || ' months'
                            FROM workspace_settings LIMIT 1)::interval;
```

Normal audit is kept indefinitely.

## 9. Repairing finance records of older versions

Versions up to 1.57 could leave finance records wrong: an invoice paid while
it was still a draft missing from the ledger, a deleted invoice still owed in
it, hours marked as billed that are on no invoice. The bugs are fixed, but no
migration touches the records they left. After upgrading, look at them once:

```bash
docker compose exec api pnpm --filter @ordi/api exec tsx src/repair-finance.ts           # a report, changes nothing
docker compose exec api pnpm --filter @ordi/api exec tsx src/repair-finance.ts --apply
```

`--apply` adds the missing ledger entries, dated when the invoice was sent
(or issued) and the money came, reverses the entries of deleted invoices, and
releases hours whose invoice is canceled or deleted, so they can be billed.
Invoices, payments, amounts and dates stay as they are. It is safe while the
app runs and safe to repeat; back up first all the same (§2).

What the records cannot settle is listed under CHECK and never changed by
`--apply` alone:

- **Hours whose invoice line is gone.** The client may have been billed for
  them under another line. The report names a group per project and likely
  invoice; compare the two, then release the groups that were not billed:

  ```bash
  docker compose exec api pnpm --filter @ordi/api exec tsx src/repair-finance.ts --release-hours=WEB:INV-2026-0004,APP:none --apply
  ```
- **Deleted invoices that had payments.** Whether the money was given back is
  not on record.
- **Payments in another currency than their invoice.** Older versions counted
  them one to one. Delete the payment and record it again with the rate.
