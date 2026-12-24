# ordi – Deployment guide (production)

The target infrastructure per the spec is **self-hosted on Dokploy** (Docker);
the only external dependencies are SMTP and S3-compatible storage. The same
stack deploys on any VPS with `docker compose`.

## 0. What gets deployed

| Service | Image | Port | Note |
|---|---|---|---|
| `db` | postgres:16-alpine | 5432 | volume `db_data`; PITR – see operations.md |
| `s3` | rustfs/rustfs | 9000 | optional (profile `s3`) – built-in S3 storage; swap it for R2/S3 if you prefer |
| `api` | `ghcr.io/romirom11/ordi` | 3000 | **the whole application**: migrations, API, workers and the built web app |

The `api` image is published automatically on every release
(`.github/workflows/image.yml`, `linux/amd64`): `docker pull
ghcr.io/romirom11/ordi:latest` works without any GitHub authentication, and
every release also has a version tag (`ghcr.io/romirom11/ordi:1.36.1`) – pin
to that (`ORDI_VERSION=1.36.1` in env) and roll back to it. The server builds
nothing: `pnpm install` and the web build happen once, in CI. You only need to
build the image locally for a fork or a change to `docker/Dockerfile.api` –
the `docker-compose.build.yml` overlay exists for that. A server running that
overlay sends no anonymous usage statistics unless `ORDI_TELEMETRY=on` is set
(`docs/telemetry.md`).

Since v1.6.0 **one container is the whole application**: `api` itself serves
the SPA, `/api/*`, SSE and the OAuth discovery for MCP (`/.well-known/*`).
There is no separate web server and nothing to configure between containers.
(The old nginx image `docker/Dockerfile.web` – deprecated since v1.6.0 – has
been removed; if you still pinned it, see step 3 below.)

## 1. Option A – Dokploy (recommended)

1. **Create a project → Compose** and point it at this repository and
   **`docker-compose.prod.yml`**. Dokploy builds nothing: the `api` service
   pulls the published `ghcr.io/romirom11/ordi` image (`pull_policy:
   always`, so every Redeploy in the panel installs the current image for the
   tag). Without `ORDI_VERSION` that is `latest`; to pin to a release, set
   `ORDI_VERSION=1.36.1` in Environment.
   The `docker-compose.yml` in the root is for running locally: it hard-wires
   values to `localhost` and publishes ports to the host.
2. **Environment** (the minimum for production):
   ```bash
   AUTH_SECRET=$(openssl rand -hex 32)
   ENCRYPTION_KEY=$(openssl rand -hex 32)     # AES-256-GCM for every stored credential, §3c
   AGENT_WORKER_SECRET=$(openssl rand -hex 32) # api ↔ agent-worker, §3b
   SMTP_URL=smtps://user:pass@smtp.example.com:465
   ```
   and edit the values in the compose file (or move them to env) to match your
   domain: `APP_URL=https://ordi.example.com`, `CORS_ORIGINS=https://ordi.example.com,tauri://localhost`.
   `APP_URL` ends up in emails and public PDF links – it must be a real
   domain.
3. **Domain + HTTPS**: in Dokploy, attach the domain to the **`api`** service
   (**port 3000**, Path `/`) – Traefik will issue the certificate. No other
   routing rules: this same service serves the site, `/api/*` (including
   SSE) and `/.well-known/*` for MCP connectors.
   Git webhooks: `https://ordi.example.com/api/v1/integrations/git/<provider>/webhook`.
   For GitHub this webhook is registered automatically if the connection was
   created via a GitHub App (Settings → Integrations → Create GitHub App); you
   only need to add it by hand for GitLab/Gitea or legacy token connections.

   **Upgrading from a version before v1.6.0?** Move the domain from the `web`
   service (port 80) to `api` (port 3000), delete the `web` service and any
   manual nginx config mount you made for it. No new env.
4. **File storage** – two paths, both via variables:
   - *External S3/R2*: set `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`,
     `S3_SECRET_KEY`, `S3_REGION`.
   - *Built-in storage* (the `s3` service, RustFS image): add
     `COMPOSE_PROFILES=s3`, `S3_ENDPOINT=http://ordi-s3:9000` and the same
     `S3_ACCESS_KEY`/`S3_SECRET_KEY` pair – it also becomes the storage's root
     credentials, so the api and the storage physically cannot drift apart.
     The api creates the bucket itself on startup (no init container), and it
     waits patiently while the storage container comes up. The address is
     `ordi-s3`, not `s3`: on a shared PaaS network (Dokploy/Coolify) the api
     sees other projects' containers, and a generic alias can resolve to a
     neighbouring project.

   The storage is not exposed externally at all: the browser uploads and reads
   files through the API, and the API talks to the bucket over the internal
   network. The storage needs no public domain, no CORS and no console.

   **Were you on the built-in MinIO (before v1.35.1)?** MinIO stopped serving
   its images anonymously – first on Docker Hub, then on quay.io – and
   `docker compose pull` on a host without a cached image failed with
   `unauthorized`. So the `minio` service (and the `minio-init` init container
   with the `minio/mc` image) has been replaced by `s3` with the RustFS image:
   the same S3 API, Apache-2.0, published on Docker Hub. The old values
   `COMPOSE_PROFILES=minio` and `S3_ENDPOINT=http://ordi-minio:9000` keep
   working (the profile and the network alias are preserved), but MinIO's data
   sits in the `minio_data` volume in its own format, and RustFS cannot read
   it. Move the files while the old MinIO container is still running (its
   cached image on the host has not gone anywhere):

   ```bash
   # 1. Bring up the new storage next to the old one (the minio profile is still active,
   #    the old `minio` container runs from the cached image):
   docker compose -f docker-compose.prod.yml up -d s3
   # 2. Copy the bucket over the S3 protocol (replace the network with the name of
   #    your stack's network – `docker network ls`; the keys are the same on both sides):
   docker run --rm --network <stack_network> rclone/rclone sync \
     :s3,provider=Minio,endpoint=http://ordi-minio:9000,access_key_id=$S3_ACCESS_KEY,secret_access_key=$S3_SECRET_KEY:ordi \
     :s3,provider=Other,endpoint=http://ordi-s3:9000,access_key_id=$S3_ACCESS_KEY,secret_access_key=$S3_SECRET_KEY:ordi
   # 3. Switch the api over: S3_ENDPOINT=http://ordi-s3:9000, COMPOSE_PROFILES=s3,
   #    docker compose up -d. The old minio container then disappears from the
   #    stack; the minio_data volume stays until you delete it yourself.
   ```

   While the old and new containers run at the same time, the `ordi-minio`
   alias resolves to one of them – so in step 2 copy before stopping the old
   one, and check `rclone size` on both sides before switching. Attachments
   that are missing from the new storage are honestly reported by the API as
   "File is missing from storage"; nothing is lost silently.
5. **First run** – seed the roles/owner (one-off):
   ```bash
   docker compose exec api \
     env SEED_OWNER_EMAIL=you@agency.com SEED_OWNER_PASSWORD='a-strong-password' \
     pnpm --filter @ordi/api seed
   ```
   Then log in as that owner; change the password of the demo users
   (`member@ordi.local`) or deactivate them in Settings → Users.
6. **Health checks**: `GET /healthz` (liveness) and `GET /readyz` (readiness,
   checks the DB) on the `api` service – add them to Dokploy/your monitoring.

## 2. Option B – bare VPS

```bash
mkdir ordi && cd ordi
curl -fsSLO https://raw.githubusercontent.com/romirom11/ordi/master/docker-compose.prod.yml
# .env: POSTGRES_PASSWORD, AUTH_SECRET, ENCRYPTION_KEY, AGENT_WORKER_SECRET, APP_URL, SMTP_URL, S3_*
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml exec api pnpm --filter @ordi/api seed   # one-off
```
There is no need to clone the repository – the image is already built. Or,
without S3 and a domain, to try it out on `localhost:8080`: the same recipe
with `docker-compose.yml` from the README.
Then put any TLS terminator (Caddy/Traefik/nginx) in front of `api` (host
port 8080 or 3000) – it proxies everything to a single port, with no separate
rules.

The public forms (intake, careers) rate-limit by client IP, read from
`X-Forwarded-For`. Only the entries your own proxies appended can be trusted,
so the API counts them from the right: `TRUST_PROXY_HOPS` (default `1`) is how
many proxies append to that header in front of `api`. One TLS terminator needs
nothing; a CDN such as Cloudflare in front of it makes `2`. Set it too low and
the limit keys on your own proxy, so every visitor shares one bucket; set it
too high and a client can forge the address. `0` ignores the header and uses
the socket address.

<a id="updating"></a>

## 3. Updating (new releases)

The standard cycle – no building on the server:

```bash
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d
```

On Dokploy the **Redeploy** button does the same (the image is pulled on
every `up`). Pinned to a version (`ORDI_VERSION=1.36.1`)? Change the value to
the new version and repeat. Rolling back is the same operation with the
previous version: `ORDI_VERSION=1.36.0 docker compose -f docker-compose.prod.yml up -d`.
The tags of every release: `1.36.1`, `1.36`, `1`, `latest`.

Migrations are **additive** and run automatically in the API container's
entrypoint before the server starts – there are no separate steps. Rollback is
safe: the previous image works with the new schema (there is no destructive
DDL). Zero downtime on a single host is not guaranteed (a few seconds of
restart).

The server reports its version in `GET /healthz`, and the application checks
it against its own:

- **Web**: after the server is updated, open tabs show a "New version
  available" banner with a reload button.
- **Desktop** updates itself via GitHub releases, but it ships its UI with it,
  so the reverse check matters too: if the server is *older* than the app, a
  warning appears with a link here. Seen it? Time to run
  `docker compose pull && docker compose up -d` on the server.
- **A newer release than the server runs** shows people who manage settings a
  "Server update" row in the sidebar. It opens what changed in every version
  since theirs, and the commands above. The row can be dismissed for that
  version; the same list stays available at the bottom of the Settings
  navigation, next to the current version. The server asks GitHub for the
  newest release at most once an hour while someone has the app open, so an
  install with no outbound network shows nothing. The browser reads the notes
  from GitHub when the list is opened. On ordi cloud (`ORDI_HOSTING=cloud`)
  the row never shows.

## 3a. Email

Mail goes out from **senders**: each is a "From" address, an optional
Reply-To and the SMTP login it is sent through. One sender is the
**system** sender: invites, password resets, replies to Intake submissions and
notification copies. Another (or the same one) is **for invoices**: invoices
and quotes (PDF + public link) go out from it by default, and in the send
dialog you can pick any other. Payment reminders go out from the same address
the invoice itself was sent from. The language of an email comes from the
recipient's locale (your own users) or from the document's language
(clients) – uk/en. Without SMTP configured, emails **are not sent**; they are
only written to the log.

Sending a document interactively happens immediately, so the user gets success
or an error in the same request. System notifications, payment reminders and
the sales-work digest first land in `email_deliveries`: a built-in worker in
the same `api` container sends them in the background, retries after errors
and recovers abandoned claims after a restart. There is no separate queue
service or process to configure. Monitoring of pending/dead/stale rows is
described in [`docs/operations.md`](operations.md).

**Where to configure it.** In the app: **Settings → Email**. There you get the
list of senders, the roles ("System", "Invoices") and, for each one, "Test
connection" (whether the port opens at all) and "Send test email" (an
end-to-end check of delivery from that exact address). Passwords are stored
encrypted and are never sent back to the client.

`SMTP_URL` and `SMTP_FROM` in `.env` are shown in the same place as the
"Server .env" sender, read-only. While the UI has no senders, it is the
system sender; as soon as the first one is added, that one becomes the system
sender (you can change this in the row menu).
SMTP settings from versions before 1.40 automatically become the "Default"
sender.

> The most common reason mail does not go out is that **the hosting provider
> blocks outbound SMTP ports** (25/465/587). In that case "Test connection"
> will show `ETIMEDOUT`. Ask the provider to open the ports, or use a mail
> service with an API over HTTPS.

**Checking before production.** `docker-compose.yml` includes `mailpit`: set
`SMTP_URL=smtp://mailpit:1025` and open http://localhost:8025 – there you can
see every email exactly as the client will receive it (HTML, text version,
attachments).

**Deliverability.** Publish DNS records for the domain you send from,
otherwise emails will land in spam or be rejected:

| Record | Example | Why |
| --- | --- | --- |
| SPF | `v=spf1 include:_spf.your-provider.com -all` | allows the provider's servers to send on behalf of the domain |
| DKIM | CNAME/TXT from the SMTP provider's panel | cryptographic signature of the email; the provider issues the selector |
| DMARC | `v=DMARC1; p=quarantine; rua=mailto:dmarc@your-domain` | policy for emails that failed SPF/DKIM |

The domain in `SMTP_FROM` must match the domain SPF/DKIM are set up for
(otherwise DMARC will not align). The default `no-reply@ordi.local` is not fit
for production. There is no handling of bounces or an unsubscribe list yet –
keep an eye on the domain's reputation in the provider's panel.

## 3b. Agents (Claude Code)

An agent employee is a user with `actor_type = 'agent'`: tasks are assigned to
it just as to a person, and the platform runs Claude Code against the
project's repository and carries the work through to a pull request. Runs are
executed by **a separate `agent-worker` service** – it is in both compose
files and starts along with everything else, with nothing to configure: the
same image, a different command, and from the environment only the API
address and the shared secret `AGENT_WORKER_SECRET`. This is the only place in
ordi where code written by the model is executed, so this container has no
`DATABASE_URL`, no `ENCRYPTION_KEY` and no `AUTH_SECRET` (details below). For
this the image includes `git`, and the Claude Code runtime itself comes with
the SDK (`@anthropic-ai/claude-agent-sdk`); the image build fails if the
binary does not resolve, so "installed but doesn't work" cannot happen here.

**Environment variables**

| Variable | Where | Default | Why |
|---|---|---|---|
| `AGENT_WORKER_SECRET` | `api` and `agent-worker` | – (required in `docker-compose.prod.yml`) | shared secret, any random string (`openssl rand -hex 32`); the worker uses it to authenticate on `/api/v1/agent-worker/*`. Without it the API answers these routes with 503 |
| `ORDI_API_URL` | `agent-worker` | `http://ordi-api:3000` in compose | the API address from inside the network; compose already sets it |
| `AGENT_WORKER_CONCURRENCY` | `agent-worker` | `2` | how many runs this process holds at once; each agent also has its own `concurrency` limit |
| `AGENT_WORK_DIR` | `agent-worker` | `/data/agent-work` | `tasks/<taskId>/agents/<agentUserId>/checkout` – a fresh clone for every run, deleted when it finishes; `tasks/<taskId>/agents/<agentUserId>/harness` – Claude Code's home with the session transcript, kept so that a follow-up and Retry continue the same conversation; both per agent, so two agents on one task never share them; cleaned up 30 days after the agent's last run on the task |
| `AGENT_WORKER_ENABLED` | `api` | `0` in compose (`1` if the variable is not set) | the built-in worker inside the API process. In compose it is disabled because runs are executed by `agent-worker`; `1` is only needed for running without compose (`pnpm dev`) or if you deliberately want everything in one container |
| `ANTHROPIC_API_KEY` | `api` | – | a fallback source **for the API key only**, so a PaaS can configure Claude without going into the UI; in Settings → Agents it shows as a read-only card. It stays on the API: the worker receives access for each run separately |

**Volume for working copies.** Both compose files mount the named volume
`agent_work:/data/agent-work` **on the `agent-worker` service** (the API does
not need it). During a run it holds a full clone of the repository, so size
the volume as `AGENT_WORKER_CONCURRENCY` × the repository size, with headroom;
between runs only the session transcripts remain (megabytes per task, 30
days). The volume must be one and the same for all workers, otherwise a Retry
on another host will not find the session and will start the task from the
branch again (see [`docs/operations.md`](operations.md)).

**Connecting Claude.** **Settings → Agents** – one workspace, one credential
for all agents. Two equally valid options:

- **Subscription.** On your own machine run `claude setup-token` (requires a
  Pro/Max/Team/Enterprise plan) and paste the resulting token – it lasts a
  year, and ordi will remind the `agents.manage` holders 14 days before it
  expires.
- **Anthropic API key.** The same dialog, a different type.

The secret is encrypted with AES-GCM (`ENCRYPTION_KEY`) and is never sent back
to the client; the card shows **who connected it** and when, because agent
runs consume that person's plan. The "Verify" button makes a minimal request
and records the result.

**Turning the assistant on.** The ordi assistant (a chat panel, ⌘J) is off
after an install or an upgrade. A holder of `agents.manage` turns it on in
**Settings → Agents → Assistant** and may set monthly limits per person, in
turns, in cost or both; the card shows this month's usage by person. It needs
nothing in the environment, only a Claude credential connected above
(subscription or API key; a Codex credential is not used for it) and the
`assistant.use` permission, which every preset role but Guest has. A turn
acts with the person's own access and asks before anything irreversible
(below). Turns run in `agent-worker` like task runs, with no repository:
each conversation keeps only its session transcript under
`AGENT_WORK_DIR/conversations/<id>`.

**Dictating to the assistant.** The composer has a microphone wherever speech
can be recognised. It needs **https**: browsers give no microphone to a page on
plain http, except on `localhost`.

- **Without any setup** the browser's own recognition is used, where there is
  one (Chrome, Edge, Safari; not Firefox, not the desktop app). It is the
  browser's service, not ordi's: **it may send the sound to the browser's
  vendor**, Google, Microsoft or Apple, and ordi gets only the text. It hears
  one language at a time. The person is told this before the first recording.
- **With the workspace's own transcription** (Settings → Agents → **Voice**,
  off by default, for `agents.manage`) recordings go from the browser to ordi
  and from there to the service you connect. It takes Ukrainian and English in
  one sentence and also works in the desktop app.
  - *OpenAI*: an API key; the model is `gpt-transcribe`. OpenAI bills the
    minutes to that key, $0.0045 each in December 2026.
  - *Your own server*: any address with an OpenAI-compatible
    `/audio/transcriptions`, given up to its `/v1`. It must be https, or http
    on this machine or on the container network under a name without dots
    (`http://whisper:8000/v1`). A key is optional. Redirects are not followed.

"Check and save" sends one second of a quiet tone and saves only if the service
answers. The key is encrypted with `ENCRYPTION_KEY` and never shown again;
change the address and it is dropped, so enter it anew. "Remove the key" works
even when the service does not answer; it also switches transcription off, and
switching it on again asks the service first.

What leaves ordi with a recording: the sound, and the names and keys of up to 50
active projects the speaker can open, so that they are spelled right. The API
holds the recording in memory while it is sent and stores neither it nor its
text; a failure is logged with the reason and the size only. What the service
keeps is up to its own terms. Limits: 3 minutes in the app, 10 MB at the API,
60 recordings an hour per person and API process. Three minutes is about
1.5 MB, so a reverse proxy with a small body limit (nginx allows 1 MB by
default) needs `client_max_body_size 11m`.

**The assistant in Telegram.** People can write to the assistant from a private
chat with a bot of your own. It needs the assistant switched on (above).

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot`,
   choose a name and a username, and copy the token.
2. Paste it in **Settings → Agents → Messengers** (`agents.manage`) and press
   "Check and connect". ordi asks Telegram who the bot is and keeps the token
   encrypted with `ENCRYPTION_KEY`; it is never shown again.
3. Each person links their own account in **Profile → Assistant in messengers**.

This is the bot people talk to. The bot that publishes to a channel is set up at
the brand; one bot can do both.

How its messages arrive (Bot settings on the same card):

- *ordi asks Telegram for them* (default). Needs only outgoing https to
  `api.telegram.org`, so it works behind a firewall and without a public
  address. The API process with workers on does it (`WORKERS_ENABLED`, on by
  default); with several, one at a time, chosen through the database.
- *Telegram sends them to ordi*. Needs `API_URL` to be an https address that
  opens from the internet: Telegram calls
  `<API_URL>/api/v1/messengers/telegram/webhook` and proves itself with a
  secret ordi made for it. A process with workers still has to run: it handles
  the messages and sends the answers.

One bot can be read by one ordi. If a second one, a test copy for example, has
the same token, Telegram gives each message to only one of them. The card then
says that another program reads the bot's messages.

What passes through Telegram: what people write to the bot, what it answers,
what waits for their approval (the record's name, the address something goes to,
the beginning of a text that replaces another), and ordi's suggestions for those
who switched them on in **Profile → Assistant in messengers** or with
`/suggestions_on`. Suggestions need no model and no setup here; the process that
handles the bot's messages sends them. While amounts are not shown in messengers,
those about invoices and money stay in ordi.
Telegram bots have no end-to-end encryption. ordi therefore never lets a turn
from a messenger read project secrets, salaries, what people's hours cost or
employees' personal data (why somebody is away, a birthday), and
gives it amounts of money only after you switch on "Show amounts in messengers".
Voice messages work once transcription is connected (Settings → Agents → Voice,
above). ordi downloads the recording from Telegram over https, holds it in memory,
sends it to that service and drops it. Each person is told once which service it
is, and nothing is sent there before that message was delivered. Limits: 3 minutes, 10 MB, 60 recordings an hour together with dictation.
A figure or a password somebody typed into a task's text is text: known shapes
of passwords and keys are removed, a sentence about money is not. ordi erases the
stored copy of a message once it is handled and of an answer once it is sent; the
conversation itself stays in ordi, as the person's private one.

`TELEGRAM_API_URL` points ordi at a
[Bot API server you run](https://github.com/tdlib/telegram-bot-api) instead of
`https://api.telegram.org`, for this bot and for publishing to channels. Run it
without `--local`: in that mode it answers with paths on its own disk, and ordi
could not download voice messages.

**The assistant in Slack.** People can also write to the assistant in a direct
message with the ordi app in Slack. It is the app that posts notifications and
takes `/ordi`; the assistant in it is off until somebody switches it on.

It needs `API_URL` to be an https address that opens from the internet, because
Slack sends the messages there. ordi has no other way to get them. Slack makes no
app at all for a plain http address, not even for notifications.

*A new app.* Connect Slack in **Settings → Integrations**: "Create the Slack app in
one click", then "Connect Slack". Then switch the assistant on in **Settings →
Agents → Messengers** (`agents.manage`), and each person links their account in
**Profile → Assistant in messengers**. While Slack makes the app it calls
`API_URL`, so ordi must already answer there. If it does not, the app is made for
notifications and `/ordi` only; update it later as below. "Connect Slack" asks for
the assistant's scopes only when the app was made with them, or from the steps
below. For an app you made at Slack by hand, take those steps too.

*An app connected before the assistant came to Slack* keeps posting notifications
and taking `/ordi` with nothing to do. For the assistant, bring it up to date. The
card in **Settings → Agents → Messengers** says what is missing and has the
manifest and the button:

0. If the card says the signing secret is missing, copy it from the app's Basic
   Information at Slack and enter it in **Settings → Integrations → Slack →
   Credentials of the app**. The other fields stay as they are. The assistant is
   not switched on without it.
1. Open the app at [api.slack.com/apps](https://api.slack.com/apps) → App Manifest.
2. Replace the manifest with the one from the card and save. If Slack says the
   address is not verified, press Verify. The manifest also sets the app's name,
   so put your own back if you had changed it.
3. Press "Connect again" on the card and allow what Slack asks for. The projects'
   channels, the linked accounts and the signing secret stay.
4. Switch the assistant on, link your account and write "help" to the app.

What the manifest holds:

| | For | Value |
|---|---|---|
| Bot scopes | notifications, `/ordi` | `channels:read`, `groups:read`, `chat:write`, `commands` |
| | the assistant | `im:history` |
| | voice clips | `files:read`; without it everything else works |
| Event | messages to the app | `message.im` → `<API_URL>/api/v1/integrations/slack/events` |
| Interactivity | buttons | `<API_URL>/api/v1/integrations/slack/interactivity` |
| App Home | writing to the app | Messages tab on, not read-only |

ordi believes only what is signed with the app's signing secret (Settings →
Integrations keeps it). `im:history` lets the app read direct messages with
itself, no channel and nobody else's messages. Do not disconnect Slack to update
the app: that switches the assistant off. Connecting another app or workspace does
too, and people then link again.

What passes through Slack is what passes through Telegram, above, and the same is
kept out of it. "Show amounts in messengers" is one setting for both. Suggestions
go to one messenger at a time, the one where the person switched them on last, and
one that came in a messenger does not come again that day in the other.
A proxy in front of ordi has to let `/api/v1/integrations/slack/*` through without
a sign-in of its own, and pass the body on unchanged.

**Sizing the worker for chat.** Task runs and assistant turns share the
worker's slots (`AGENT_WORKER_CONCURRENCY`). A queued turn is claimed before
queued task runs, and the standalone worker long-polls the API, so with a
free slot a turn starts within about a second. With every slot busy, a
person's message waits until a run ends: with the default of 2 and two long
task runs, that can be many minutes. Automation runs take the same slots,
after assistant turns. If people use the assistant while
agents work tasks, raise `AGENT_WORKER_CONCURRENCY` or add a second
`agent-worker` replica on the same `agent_work` volume. A turn holds no
checkout and lasts seconds to minutes, so it costs little memory beside a
task run; each person runs at most 2 turns at a time.

**Automations.** Scheduled automations need nothing to configure: the
`api` container checks every minute for due ones, alongside its other
scheduled jobs, and is safe to run on several replicas. Event automations
start from the outbox, like the other event consumers, so a backed-up event
queue delays them (Settings → Event queue).

**`invoice.overdue` after upgrading to automations.** The event is now
published by a daily sweep, once per overdue spell of an invoice, whatever
its reminder rules and even with reminders paused. It used to go out with
every overdue reminder. Webhook subscribers to it get one delivery per spell
from then on. Invoices already overdue at the upgrade are marked as
announced by migration `0062`, so they send nothing: no burst of events,
runs or webhooks. A payment or a new due date ends the spell, and an
invoice that falls overdue again is announced again. A bulk task edit now
sends `task.updated` for each task it changed, not for tasks already as
asked, and a bulk edit that names nothing to change gets a 400. Their runs execute in
`agent-worker` like assistant turns. Local times are read in the workspace's
time zone, Europe/Kyiv unless it is changed (`PATCH /api/v1/settings/workspace`,
`timezone`).

**GitHub App: new permissions.** The manifest now requests `contents: write`
and `pull_requests: write` – the agent pushes its branch and opens the PR with
the installation token. New apps are created with them already; **GitHub does
not extend an existing installation by itself** – the organisation owner has
to accept the new permissions (GitHub will send a request, and the state is
visible in Settings → Integrations). Until they do, reads and webhooks work,
but the agent's push fails.

**GitHub App: failed checks.** Automations on "checks fail on a pull request"
need one more permission, `checks: read`, and the `check_suite` event. The app
also asks for `actions: read`, to read the logs of failed jobs ("Failed builds"
below). New apps ask for all three. An app created before this release goes on
working without them, and only what needs them stays silent.
Settings → Integrations → GitHub shows what is missing and links to both
steps:

1. On the app's page, under **Permissions & events**, set Checks and Actions
   to read-only, tick **Check suite** under "Subscribe to events" and save.
2. Approve the new permissions for each account the app is installed on.
   GitHub shows the request on the installation's page.

**Bitbucket: failed checks.** The webhooks ordi registers now include the
build status events (`repo:commit_status_created`,
`repo:commit_status_updated`). A repository bound before this release gets
them with the connection's next **Sync** (Settings → Integrations →
Bitbucket) or when the workspace is connected again. The event needs no new
permission of the token; reading Pipelines logs does ("Failed builds" below).

**Agent workers and pull requests.** A worker tells the API which commit it
is about to push, so that an agent's own push starts no automation. Update
`agent-worker` together with `api`: with an older worker, a push to GitHub is
still recognised while the run is going, and one to Bitbucket is not.

**Reviews of pull requests.** A project can have an agent review its pull
requests. It is off until a project admin chooses the agent and switches it
on. There is nothing to configure in the environment. The agent must run on
Claude Code; its reviews use the Claude credential above and the slots of
`agent-worker`.

- **Update `api` and `agent-worker` together.** A worker from before this
  release is never handed a review: reviews wait in the queue until the worker
  is updated. A newer worker on an older API goes on with its other runs.
- **GitHub App.** No new permission. A review's files are fetched with a
  separate installation token limited to that repository and `contents: read`;
  the comments are posted by `api` with the installation token
  (`pull_requests: write`). Without that permission the review is done and
  kept in ordi, marked as not posted.
- **GitHub and Bitbucket connected with a token.** Such a token cannot be
  narrowed, so the worker fetches with the connection's own. On Bitbucket it
  needs `read:repository:bitbucket`, `read:pullrequest:bitbucket` and
  `write:pullrequest:bitbucket`, which the connection already asks for.
- **What Bitbucket lacks.** It has no review object: ordi writes one summary
  comment and one comment per finding on a line. A pull request from a fork is
  skipped with a reason, because the connection's token does not reach the
  fork.
- **Disk.** A review has a directory of its own, `AGENT_WORK_DIR/reviews/<runId>`,
  removed when the run ends, and the agent's session in it before every
  attempt. What a stopped worker leaves there goes after two
  days.
- **Pull requests from strangers.** On a public repository anyone can open a
  pull request from a fork and name any task of the project it is bound to.
  On GitHub that starts a review where automatic review is on, bounded by the
  project's monthly budget and size limit, and a status rule of the project
  moves the task. The reviewer has no tool that acts, so what the pull request says can
  at worst spoil its own review. It starts no automation, unless the automation
  has "Also start on pull requests from forks" on; the automation's card counts
  the ones it passed over. Such an automation's agent can read the pull
  request's title, branch and author through ordi and has the tools it was
  given, so switch this on only for an agent with little access. The cap of
  runs per hour (10 unless changed) bounds how often it starts.
- **An agent's own pull request.** What a review finds in it goes back to the
  agent that wrote it, which can run commands, twice at most and only on a
  commit it pushed itself. The findings are a model's reading of the code, the
  task and its comments. The run is told to check them and gets no project
  secrets. It is paid like any run of that
  agent, not from the project's review budget. Update the worker together with
  the API: an older worker's follow-up fails with a message saying so.
- **Failed builds.** A project can also have its agent read a failed build and
  explain it on the task. This is a switch of its own, off until a project
  admin sets it. It needs the event for failed checks (above) and the right to
  read logs:
  - GitHub App: `checks: read` for the checks and `actions: read` for the logs.
    Without the first the build is skipped as `checks_not_readable`. Without
    the second only what the checks say of themselves is read, and when that
    is nothing the build is skipped as `logs_not_readable`.
  - Bitbucket: `read:pipeline:bitbucket` on the token, which a token made
    before this release may lack. Make a new one with it and connect the
    workspace again.
  - Only logs of GitHub Actions and Bitbucket Pipelines can be read. Of any
    other CI ordi sees the name, the description and the annotations or status
    it leaves on the commit. A Bitbucket pull request from a fork is skipped,
    as for reviews.
  - `api` fetches the logs. The forge redirects to a storage host of its own,
    so a firewall in front of `api` has to let https out to those too. Such a
    link is followed to public addresses only: a GitHub Enterprise Server that
    keeps its logs on a private network is read without them.
  - Values of the projects' secrets are taken out of a log, and of the names,
    descriptions and links of the checks, before anything is stored or a model
    sees it. With an outside secrets provider that does not answer, ordi asks
    again for a quarter of an hour, and then the build is not read
    (`secrets_unavailable`).
  - Update `api` and `agent-worker` together, as for reviews.
- **What remains.** The reviewing agent cannot run anything, and its three
  tools are held to its checkout. But a task run with a shell in the same
  `agent-worker` container shares its OS user and volume (ORD-72): while both
  are going, that shell can read the review's files, as it can those of any
  other run. A review adds nothing a task run could not reach before. For code
  that must not meet other runs, give it an ordi of its own.

**MCP connectors.** Connectors are connected in **Settings → Connectors**
(the `integrations.manage` permission), and the agent's card is where you mark
which ones it is allowed to use. The agent does not reach them directly but
through the ordi gateway (`POST /api/v1/mcp-connectors/:slug/mcp`), so no
upstream secret ever reaches the agent's process. Connectors with OAuth need a
publicly reachable callback:

```
APP_URL/api/v1/mcp-connectors/oauth/callback
```

It has to open **in the browser of the administrator** giving consent, which
means `APP_URL` again must be a real https domain (as for MCP discovery too,
§5). A local instance without a public domain cannot connect such connectors.

**Permissions.** Everything to do with agents – Claude access, creating
agents, limits, the assignment policy, the list of allowed connectors,
cancelling runs – is under the new `agents.manage` permission. Owner and Admin
get it automatically (the `0035_ai_agents.sql` migration backfills it into
these two roles); it can be granted to any custom role in the role matrix. The
agent itself works under an ordinary role – the `Agent` preset (projects.read,
projects.write, kb.read) – and sees only the projects it is a member of.

**Project secrets in runs.** A project secret with *Available to AI agents* on
reaches the run of an agent that is a member of the project as environment
variables, decrypted by the API and handed to the worker with the run, like
the Claude credential. The agent's instructions name the variables, never the
values. The values are redacted from the run log and from everything the run
writes back to ordi, and a branch whose commits contain one is not pushed.
An agent with network access could still send a value elsewhere: give agents
test keys, and keep production secrets switched off unless a run needs them.

**Project secrets from Doppler.** A workspace admin connects Doppler in
**Settings → Integrations → Doppler** with a service token. A service token is
scoped to one config, and read access is enough. The admin links the
connection to the projects that may use it. People on those projects add its
secrets by name from **Resources → Add → Add from Doppler**. ordi stores the
token encrypted with `ENCRYPTION_KEY`, together with the Doppler name each
field reads. It never stores the values: the API fetches them from
`https://api.doppler.com` when someone opens a field and when an agent run
starts. A value rotated in Doppler is therefore what the next reveal or run
gets.

The **api** container needs outbound HTTPS to `api.doppler.com`; the worker
does not, because it gets the values with the run, as above. If Doppler is
unreachable or the token is revoked:

- the secret shows the error;
- a run starts without that secret and notes why in its log;
- removing the connection keeps its secrets, marked disconnected, until
  someone deletes them or links them to another connection.

**Why the worker is a separate container.** An agent run is the only place in
ordi where code written by the model is executed. The child process already
gets a rebuilt environment without `DATABASE_URL`, `ENCRYPTION_KEY`,
`AUTH_SECRET`, S3 and SMTP, the run token is revoked at the end, and there are
allow and deny lists of tools – but the blast radius of an escape from this
process equals the container it lives in, and the `api` container holds
everything.

So the worker runs **as a separate process without a database**: it talks to
the API only over HTTP (`/api/v1/agent-worker/*`) and holds only what a single
run needs – the Claude credential, the repository token, its own run token
and the project secrets switched on for agents, each of which is scoped or
revoked. The worker must have no `DATABASE_URL`,
`ENCRYPTION_KEY` or `AUTH_SECRET` – it will not ask for them, and if a PaaS
injects them into every container of the project, the worker writes a warning
about it to the log. Runs are taken from the queue via `FOR UPDATE SKIP
LOCKED` on the API side, so the same run will not execute twice, even if
`AGENT_WORKER_ENABLED=1` is mistakenly turned on on the API. You can give the
worker its own CPU/memory limits, a separate network (it only needs the API,
GitHub and Anthropic), and eventually its own virtual machine – the API does
not know about any of this. The worker's state is visible in
**Settings → Agents** (heartbeat every 15 seconds).

**Approval of irreversible actions is a guardrail, not a sandbox.** With
"Ask before irreversible actions" (on by default, and always for the
assistant), an agent's call to send an invoice, delete a status, or rewrite a
task's title or text, a page, a note or a project through ordi's own tools
waits for a person to approve it, and its run token is refused on the REST
API outside ordi's MCP server. That catches an agent's mistakes. It does not contain an agent that sets out to get around it with
its shell: concurrent runs in one `agent-worker` container share an OS user,
so a run's shell can read a sibling run's token, which may carry no such
policy (separate users per run are ORD-72). With the built-in worker
(`AGENT_WORKER_ENABLED=1`) the shell runs as the API process's own user in
the `api` container and reaches what the API holds, so keep runs in the
`agent-worker` container (`AGENT_WORKER_ENABLED=0` on `api`, the compose
default). Connector tools are not covered at all. The image sets
`NODE_OPTIONS=--disable-sigusr1`, which every Node process of both services
inherits – pnpm, the tsx CLI and the server or worker it starts – so none of
them opens a debugger on SIGUSR1. If you set `NODE_OPTIONS` yourself, keep
`--disable-sigusr1` in it.

**Codex runs without its own sandbox in Docker.** On Linux, Codex sandboxes
each command it runs with bubblewrap, which needs an unprivileged user
namespace, and Docker's default seccomp profile refuses one. The first time
the worker uses Codex it checks once (`unshare --user --map-root-user
--mount --pid --fork true`) and logs the result (`codexSandbox: on|off`). If
the check fails, Codex runs and its credential and branch-name calls use
`sandbox_mode="danger-full-access"` in place of `workspace-write` and
`read-only`: the `agent-worker` container is the sandbox, as it is for Claude
Code, and network access is what runs already had. To have Codex's own
sandbox as well, grant the container user namespaces, for example
`security_opt: [seccomp=unconfined]` on `agent-worker` (or a seccomp profile
that allows `unshare` and `clone` with `CLONE_NEWUSER`); on a host that
restricts them, such as Ubuntu 24.04 with
`kernel.apparmor_restrict_unprivileged_userns=1`, allow them there too. The
worker picks the sandbox up on its next start.

**Upgrading from v1.33 or older?** Add `AGENT_WORKER_SECRET` to the
environment – without it `docker-compose.prod.yml` now does not come up. If
you had already uncommented `agent-worker` yourself, remove your copy: the
service is now in the file. If `api` had `AGENT_WORKER_ENABLED=1` in env,
delete it, so that it does not pick up runs alongside the worker. The
`agent_work` volume is the same, so session transcripts do not go anywhere.

**Everything in one container.** Not recommended, but possible: on `api` set
`AGENT_WORKER_ENABLED=1`, mount `agent_work:/data/agent-work` on it and bring
it up with `--scale agent-worker=0`. The worker inside `api` calls the same
functions directly.

**An init in the container.** When a run ends, the worker ends every process
it started, background commands included. Both compose files start `api` and
`agent-worker` with `init: true`, so an init process reaps them; without one
they pile up in the process table as zombies, one set per run.
If you start the image some other way, give it an init too (`docker run
--init`, or the platform's equivalent).
A daemon that rewrites its environment and calls setsid (nginx,
`redis-server --daemonize yes`, PostgreSQL, php-fpm) is still ended when its
working directory is inside the run's checkout, but one that changes to `/`
outlives the run; closing that gap needs a cgroup per run, a separate
security task. That match never reaches a process that started before the
run (the agent harness), the worker's own git commands (git's automatic gc
and maintenance run in the foreground, so they stay with the worker), a
process with a terminal (a `docker exec` shell, an editor), a checkout that
another run of the same task still holds, or a checkout outside
`AGENT_WORK_DIR`. One case still matches: a non-interactive `docker exec`
(no `-t`, for example `docker exec agent-worker sh -c 'cd … && pnpm test'`)
started while a run is live, with its working directory in that run's
checkout, is ended with the run. Run such commands with `-t`, outside the
checkout, or when no run is working on the task.

## 3c. Encryption key

`ENCRYPTION_KEY` encrypts every credential ordi stores: git, Slack and SMTP
passwords and tokens, the GitHub App key, mailbox passwords, the workspace
Claude credential and MCP connector secrets. Anyone holding a database dump
*and* the key can read them, so keep the key out of the database host's
backups and treat it like the database password.

**Production refuses to start** without a key, with one that is not 64
hexadecimal characters, or with the all-zero development key – the server
logs what to do and exits. Generate a key with `openssl rand -hex 32`.

**Where the key comes from**, first match wins:

1. `ENCRYPTION_KEY` – the key itself.
2. `ENCRYPTION_KEY_FILE` – a file holding it. If the file does not exist, the
   api generates a random key into it on first start (mode `0600`). The
   quick-start `docker-compose.yml` uses this with the `ordi_keys` volume, so
   a fresh install has a real key with nothing to configure. **Back up that
   volume together with the database** – without it, stored credentials
   cannot be read.
3. Outside production only, the all-zero development key.

Do not use `ENCRYPTION_KEY_FILE` on a platform without persistent volumes:
the next redeploy would generate a different key. Set `ENCRYPTION_KEY` there.

**Rotating the key**, or moving an install off the zero key:

1. Set the new key as `ENCRYPTION_KEY` and the old one as
   `ENCRYPTION_KEY_PREVIOUS` (comma-separated if there are several), then
   restart. Everything stays readable: values name the key they were
   written with, and new writes use the new key.
2. Re-encrypt what is stored (safe while the app is running, and safe to
   repeat):
   ```bash
   docker compose exec api pnpm --filter @ordi/api exec tsx src/rotate-encryption-key.ts --dry-run
   docker compose exec api pnpm --filter @ordi/api exec tsx src/rotate-encryption-key.ts
   ```
   It scans every text and jsonb column for encrypted values, so there is
   no list of tables to keep up to date. It exits non-zero and names the
   column when a value opens with none of the known keys: add the key that
   value was written with to `ENCRYPTION_KEY_PREVIOUS` and run it again.
3. When it reports nothing left to re-encrypt, remove `ENCRYPTION_KEY_PREVIOUS`.

An install started from the quick-start compose file before this change
used the all-zero key. If you download the new `docker-compose.yml`, it
already lists the zero key as previous. Run step 2 once to move everything
onto the generated key. If you keep the old compose file, set a key in
`.env` (`ENCRYPTION_KEY=…` and `ENCRYPTION_KEY_PREVIOUS=000…0`, 64 zeros)
and do the same.

## 3d. Anonymous usage statistics

Once a day the api sends one anonymous event to the ordi maintainers'
PostHog project: counts of active people and of changes per module, the
version, which modules are on and how much goes through agents and MCP
clients – never a name, an email, the workspace name or domain, an entity
id, any content or an IP address. [`docs/telemetry.md`](telemetry.md)
lists every field.

It is on by default. To switch it off:

- in the app: Settings → Workspace → Usage statistics;
- for good, on the server: `ORDI_TELEMETRY=off` (or `DO_NOT_TRACK=1`) in
  the api's environment. Both compose files pass it through from `.env`.

`ORDI_TELEMETRY_HOST` and `ORDI_TELEMETRY_KEY` send the event to a PostHog
of your own instead.

## 4. Required for production (checklist)

- [ ] `AUTH_SECRET`, `ENCRYPTION_KEY` and `AGENT_WORKER_SECRET` – random
      32-byte values, in env only (or `ENCRYPTION_KEY_FILE` on a persistent
      volume, §3c). The api refuses the all-zero key in production.
- [ ] `APP_URL`/`CORS_ORIGINS` = the real https domain.
- [ ] SMTP configured (without it emails are only logged), `SMTP_FROM` on
      your domain, SPF/DKIM/DMARC published – see §3a.
- [ ] S3 (external or the built-in `s3` profile) – otherwise attachments are unavailable (the API honestly answers
      "Object storage is not configured"). The storage is not exposed
      externally – files go through the API (see §4).
- [ ] **Backups**: PITR via WAL-G (RPO ≤ 5 min) + replication of the
      attachments bucket – step-by-step instructions and the restore runbook:
      `docs/operations.md`.
- [ ] Monitoring: `/healthz`, `/readyz`, dead-letter depth, WAL lag –
      SQL queries for alerts in `docs/operations.md` §5.
- [ ] (Optional) **Agents**: Claude connected, the `agent_work` volume on the
      `agent-worker` service, the new GitHub App permissions accepted – §3b.
      If there will be no agents, you can skip bringing the service up
      (`--scale agent-worker=0`); without Claude connected it sits idle anyway.

- [ ] (Optional) `SENTRY_DSN` (API) and `VITE_SENTRY_DSN` (web, set at
      web image build time) for error reports.
- [ ] Decide on the anonymous usage statistics (§3d): on by default, off
      with `ORDI_TELEMETRY=off` or in Settings → Workspace.
- [ ] Invoice and quote PDFs need no additional binaries: the branded
      document (logo, accent colour, both parties' details, payment details,
      Cyrillic) is rendered by the API itself. The logo, details and default
      text are set in Settings → Workspace / Invoices.

## 5. Desktop and MCP

- **Image**: the same tag triggers `.github/workflows/image.yml` – a build of
  `docker/Dockerfile.api` (`linux/amd64`), a push to `ghcr.io/romirom11/ordi`
  with the tags `<version>`, `<major>.<minor>`, `<major>`, `latest`,
  `sha-<commit>`, and a check that the image pulls **without authentication**
  and answers `/healthz` with its version. A green workflow means exactly
  "pull works": if the package turns out to be private, the anonymous pull
  step fails with instructions on where to make it public. Running the
  workflow manually on a branch publishes only `sha-<commit>` – a preview
  image that never touches `latest`.
- **Desktop**: pushing a `v*` tag to GitHub triggers `.github/workflows/desktop.yml`
  (macOS universal / Windows msi / Linux AppImage+deb via tauri-action).
  For a signed updater, set the secrets `TAURI_SIGNING_PRIVATE_KEY(_PASSWORD)`.
  On first launch the app asks for the instance URL – your `https://ordi.example.com`.
- **MCP agent**: create an API token in your Profile (scope ⊆ your role) and run
  `pnpm --filter @ordi/mcp start` with `ORDI_API_URL=https://ordi.example.com` and
  `ORDI_API_TOKEN=<token>` on the agent's machine.
- **MCP connector (Claude, Cursor) via OAuth**: the client points at
  `https://ordi.example.com/api/v1/mcp`, and from there the client does
  everything itself – discovery, registration, login, consent. Requirements
  for your proxy:
  - **`Host` and `X-Forwarded-Proto` must reach the API.** Discovery returns
    absolute URLs and builds them from these headers. If the proxy drops them,
    the client gets an address that does not exist from outside, and says
    something like "couldn't register with the sign-in service". If the domain
    points straight at `api`, there is nothing to do; for your own proxy,
    check by hand:
    ```
    curl -s https://ordi.example.com/.well-known/oauth-authorization-server
    ```
    `issuer` and `registration_endpoint` must be on your public domain, not
    on `localhost` or `api:3000`.
  - **Public HTTPS.** Registration is done by the client's server, not by
    your browser, so the instance must be reachable from the internet over
    https. For an instance on a local network the OAuth connector will not
    work – the token remains the option there.
  - `APP_URL` is now only needed as a fallback (and for email links), but
    keep it up to date.
  - **Tools on demand.** For a client that lists every tool up front (Codex,
    Cursor), add `?tools=on-demand` to the URL:
    `https://ordi.example.com/api/v1/mcp?tools=on-demand`. The client then
    gets the most used tools plus `tool_search` and `tool_call`, which reach
    the rest, instead of every schema on every turn. Claude Code and claude.ai
    already load tools on demand: connect them without it. Write the option
    exactly so, in lower case: any other spelling lists every tool. In a
    shell command, quote the URL (`'…/mcp?tools=on-demand'`), or zsh takes
    the `?` for a glob. The stdio server takes `ORDI_MCP_TOOLS=on-demand`.

  **Connections.** Each sign-in is a connection of its own: someone running
  Claude Code on a laptop and on a server keeps both, and signing in again
  never cuts off an earlier one. The consent page asks whether the client
  works as the person or as their own agent (Profile → Connections → Your
  agent). Profile → Connections → Connected clients lists every connection on
  a line of its own, with its last use and its own Disconnect. Clients often repeat the sign-in, so the worker
  revokes, every hour, a token issued by the OAuth sign-in that was **never
  used within 24 hours** of being issued, or **not used for 90 days**. A
  client listing its tools counts as use. Every revocation is logged in the
  activity log as `token_revoked` by `system`, with `reason: never_used` or
  `idle`. The clean-up never touches tokens made by hand, tokens issued from
  the My agent card or for a team bot, or agent-run tokens.
