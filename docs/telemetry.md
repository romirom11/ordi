# Anonymous usage statistics

Once a day, every ordi server sends one small event that says, in counts
only, how much the install is used. Nothing in it says **who** uses it: no
names, no emails, no workspace name, no domain, no entity ids, no text
anyone wrote, no IP address.

It is on by default. An admin switches it off in **Settings → Workspace →
Usage statistics**, and a server operator switches it off for good with
`ORDI_TELEMETRY=off` (or `DO_NOT_TRACK=1`).

## Why

ordi is free and self-hosted, so its maintainers cannot otherwise tell
whether installs are alive, how many people work in them, which modules
matter and which go unused, how much work goes through agents and MCP
clients, and which versions are still out there – all of which decides what
gets fixed and built next, and how long an old version needs to keep
working.

## What is sent

One event, `instance_heartbeat`. The exact JSON your server would send right
now is in **Settings → Workspace → Usage statistics → Show what is sent**:
that view is built by the same code that sends it.

| Field | What it is |
|---|---|
| `distinct_id` | The install's id: a random UUID the database made once (`workspace_settings.instance_id`). It is not derived from the domain, the workspace name or anything else. |
| `uuid` | The event's own id, made from the install's id and the UTC date (UUID v5): an install sends at most one event a day, however many API replicas it runs. |
| `timestamp` | When it was built. |
| `$geoip_disable`, `$process_person_profile` | Tell PostHog not to look up a location from the connection and not to build a person profile. |
| `$lib` | Always `ordi-api`. |
| `schema_version` | The version of this list of fields (1). |
| `app_version` | The ordi version, e.g. `1.49.0`. |
| `hosting` | `cloud` on ordi cloud (its tenants run with `ORDI_HOSTING=cloud`), `self_hosted` everywhere else. |
| `deployment` | `docker`, `kubernetes` or `other`. |
| `url_scope` | Where the server's `APP_URL` points, as one label, never the address itself: `loopback` (`localhost`, `127.0.0.0/8`, `::1`, `0.0.0.0` – someone trying ordi on their own machine, as the quick start does), `private` (a home or office network: `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `100.64/10`, IPv6 `fc00::/7` and `fe80::/10`, names ending `.local`, `.lan`, `.internal` or `.home.arpa`, and names with no dot), `public` (anything else) or `unknown` (unset or unreadable). |
| `install_age_days` | Whole days since the install's database was set up (`workspace_settings.created_at`): a new install from one that ran before the statistics existed. |
| `users_active`, `users_total` | People (not agents) with an account, active and in all. |
| `people_locale_uk`, `people_locale_en`, `people_locale_other` | How many active people use the interface in Ukrainian, in English, in anything else. |
| `dau`, `wau`, `mau` | People active in the last 1, 7 and 30 days. Active means they changed something (the activity log), signed in, or used a token of theirs – an MCP client, the desktop app's or a script's. |
| `people_desktop_30d`, `people_web_30d` | People signed in to the desktop app, and in a browser. A sign-in lasts a fixed 30 days, so this is who signed in within the last 30 days; someone who uses both is counted in both. A sign-in that did not say which app it came from (one made before this was recorded, or by an older app) is counted in neither. |
| `size_projects`, `size_clients`, `size_tasks` | How many projects, clients (CRM companies) and tasks the install has, as a range, never the number: `0`, `1-10`, `11-50`, `51-200`, `201-1000` or `1000+`. Deleted and archived records are not counted; a task counts while its project is not deleted. Enough to tell an install in real use from someone trying ordi out, without saying how big anyone's business is. |
| `modules_enabled` | Which of `crm`, `kb`, `time`, `finance`, `people`, `resourcing`, `dashboards`, `content` are switched on. |
| `activity_1d_<module>`, `activity_30d_<module>` | How many changes were recorded in the last 1 and 30 days, per area: `projects`, `crm`, `kb`, `time`, `finance`, `people`, `resourcing`, `dashboards`, `content`, `agents`, `settings`, `other`. |
| `actions_1d_people`, `actions_30d_people` | Of those, how many people made. |
| `actions_1d_agents`, `actions_30d_agents` | How many agents made. |
| `actions_1d_assistant`, `actions_30d_assistant` | How many people made through the ordi assistant. |
| `agent_runs_1d`, `agent_runs_30d` | Agent runs started in the last 1 and 30 days. |
| `agent_runs_30d_task`, `agent_runs_30d_conversation`, `agent_runs_30d_automation` | The last 30 days' runs by what started them: a task, an assistant conversation, an automation. |
| `agents_ordi`, `agents_ordi_enabled` | Agents ordi runs itself (Settings → Agents), and how many of them are switched on. |
| `agents_external_team`, `agents_external_personal` | Agents that connect from outside: shared team bots and people's own. |
| `mcp_clients_active_30d`, `mcp_people_active_30d` | MCP clients (Claude, Cursor and the like) used in the last 30 days, and how many people they belong to. |

Every value is a number, a true/false, a version or one of the fixed labels
above. The number of projects, clients and tasks is turned into its range on
the server; the number itself is never sent. What a record is called, who made it and what it says never leaves
the server.

## How often

Once a day, at 03:20 UTC (pg-boss; every 24 hours if pg-boss is
unavailable), and a minute after the server starts. A restart or a second API replica sends the
same event again, and PostHog keeps one: its `uuid` is the same for the
install and the day.

Nothing is sent until the setup wizard has made the first account: a server
started and never set up is not counted. Once setup is done, the next daily
run or the next restart sends.

## Where it goes

To the ordi project in [PostHog](https://posthog.com)'s EU cloud
(`https://eu.i.posthog.com`), over HTTPS, with a five-second timeout. A
failed send is logged at debug level and retried the next day; it never
affects anything else the server does. The server forwards no client IP
address, and the event asks PostHog not to look one up. PostHog does see the
address the server connects from, as any HTTPS request does; the ordi
project in PostHog is set to discard IP data, so it is not stored with the
event.

Operators who want the numbers themselves can point the event at a PostHog
of their own with `ORDI_TELEMETRY_HOST` and `ORDI_TELEMETRY_KEY`.

## Turning it off

- **In the app:** Settings → Workspace → Usage statistics → switch off
  "Send anonymous usage statistics". Anyone who may manage workspace
  settings can do it; it is recorded in the audit log.
- **On the server:** set `ORDI_TELEMETRY=off` (or the cross-tool
  `DO_NOT_TRACK=1`) in the api's environment and restart. Nothing is sent
  whatever the setting says, and the settings page shows the switch off and
  says the server has disabled it.

A development server (`NODE_ENV` other than `production`) never sends;
`ORDI_TELEMETRY=on` makes it, for testing the statistics themselves.

An image built from a checkout with `docker-compose.build.yml` (a branch, a
fork, a Dockerfile change) runs with `ORDI_TELEMETRY=off` unless `.env` sets
`ORDI_TELEMETRY=on`. That holds on a production server too: if you run a fork
of ordi with that overlay and want to be counted, set `ORDI_TELEMETRY=on`.
Servers that run the published image (`docker-compose.yml` or
`docker-compose.prod.yml` alone) are not affected.

## Environment variables

| Variable | Default | |
|---|---|---|
| `ORDI_TELEMETRY` | – | `off` disables sending; `on` lets a development server send. |
| `DO_NOT_TRACK` | – | `1` disables sending, like `ORDI_TELEMETRY=off`. |
| `ORDI_TELEMETRY_HOST` | `https://eu.i.posthog.com` | The PostHog host the event goes to. |
| `ORDI_HOSTING` | – | `cloud` on ordi cloud's tenants; leave unset on your own server. |
| `ORDI_TELEMETRY_KEY` | the ordi project's key | The PostHog project key, for sending to a PostHog of your own. Empty uses the default; to stop sending, set `ORDI_TELEMETRY=off`. |
