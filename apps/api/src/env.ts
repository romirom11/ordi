/** Environment configuration. Secrets only from env (PRD §19.1). */

function required(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing env ${name}`);
  return v;
}

/**
 * Public origin the API is reachable at, without a trailing slash and without a
 * trailing `/api` segment. Every absolute URL we hand to GitHub/Slack already
 * carries the `/api/v1/...` prefix, so an `API_URL=https://host/api` – the
 * natural thing to write when the router forwards `/api/*` – would otherwise
 * produce `https://host/api/api/v1/...` and 404 every OAuth redirect.
 */
export function normalizeApiUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '').replace(/\/api$/i, '');
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  isProd: process.env.NODE_ENV === 'production',
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: required('DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/ordi'),
  appUrl: process.env.APP_URL ?? 'http://localhost:5173',
  apiUrl: normalizeApiUrl(process.env.API_URL ?? 'http://localhost:3000'),
  authSecret: process.env.AUTH_SECRET ?? 'dev-insecure-secret-change-me',
  /**
   * Reverse proxies in front of the API that append to X-Forwarded-For. The
   * client IP is the entry this many hops from the right – the one the
   * outermost trusted proxy saw. 0 ignores the header and uses the socket.
   */
  trustProxyHops: Math.max(0, Number.parseInt(process.env.TRUST_PROXY_HOPS ?? '1', 10) || 0),
  /** GitHub OAuth app credentials for connecting git accounts (PRD §13.1). */
  githubOAuthClientId: process.env.GITHUB_OAUTH_CLIENT_ID ?? '',
  githubOAuthClientSecret: process.env.GITHUB_OAUTH_CLIENT_SECRET ?? '',
  /** Slack app credentials for the workspace Slack connection (OAuth v2). */
  slackClientId: process.env.SLACK_CLIENT_ID ?? '',
  slackClientSecret: process.env.SLACK_CLIENT_SECRET ?? '',
  /** Slack request-signing secret – verifies inbound events & slash commands. */
  slackSigningSecret: process.env.SLACK_SIGNING_SECRET ?? '',
  /**
   * 32-byte hex key for AES-256-GCM: every credential ordi stores (git, Slack,
   * SMTP, agent credentials, MCP connectors, project secrets). Resolved and
   * checked by lib/encryption-keys.ts – see there for ENCRYPTION_KEY_FILE and
   * the production rules.
   */
  encryptionKey: process.env.ENCRYPTION_KEY ?? '',
  /** A file holding the key; generated on first start when it does not exist (quick-start compose). */
  encryptionKeyFile: process.env.ENCRYPTION_KEY_FILE ?? '',
  /**
   * Keys the data may still be encrypted with, comma-separated: set the old
   * key here while rotating, until `rotate-encryption-key` has re-encrypted
   * everything with ENCRYPTION_KEY.
   */
  encryptionKeysPrevious: (process.env.ENCRYPTION_KEY_PREVIOUS ?? '').split(',').map((k) => k.trim()).filter(Boolean),
  smtpUrl: process.env.SMTP_URL ?? '',
  smtpFrom: process.env.SMTP_FROM ?? 'ordi <no-reply@ordi.local>',
  s3: {
    endpoint: process.env.S3_ENDPOINT ?? '',
    bucket: process.env.S3_BUCKET ?? 'ordi',
    accessKey: process.env.S3_ACCESS_KEY ?? '',
    secretKey: process.env.S3_SECRET_KEY ?? '',
    region: process.env.S3_REGION ?? 'auto',
  },
  // Desktop (Tauri) origins are always allowed on top of the configured list –
  // the desktop app authenticates with bearer tokens, and forgetting them in
  // CORS_ORIGINS would silently lock every desktop client out.
  corsOrigins: [
    ...new Set([
      ...(process.env.CORS_ORIGINS ?? 'http://localhost:5173').split(','),
      'tauri://localhost',
      'http://tauri.localhost',
    ]),
  ],
  /** GitHub repo the in-app download page offers desktop builds from. */
  desktopReleasesRepo: process.env.DESKTOP_RELEASES_REPO ?? 'romirom11/ordi',
  /** The Telegram Bot API: Telegram's own, or a Bot API server you run (docs/deployment.md). Content publishes and the assistant talks through it. */
  telegramApiUrl: (process.env.TELEGRAM_API_URL ?? 'https://api.telegram.org').replace(/\/+$/, ''),
  /** Slack's Web API. Another address is for a stand-in, in tests. */
  slackApiUrl: (process.env.SLACK_API_URL ?? 'https://slack.com/api').replace(/\/+$/, ''),
  /** disable workers (e.g. in tests) */
  workersEnabled: process.env.WORKERS_ENABLED !== 'false',
  /** AI agent employees (plan 2026-09-05-001): the in-process run worker. */
  agentWorkerEnabled: process.env.AGENT_WORKER_ENABLED !== '0' && process.env.AGENT_WORKER_ENABLED !== 'false',
  agentWorkerConcurrency: Math.max(1, Number(process.env.AGENT_WORKER_CONCURRENCY ?? 2)),
  /** Fresh checkouts per run live here; documented as a volume in deployment.md. */
  agentWorkDir: process.env.AGENT_WORK_DIR ?? '/data/agent-work',
  /**
   * Shared secret between the API and a worker process of its own. Set on
   * both: the API opens /api/v1/agent-worker/* to it, the worker presents
   * it. Unset, the API has no worker endpoint and only its in-process
   * worker can run agents.
   */
  agentWorkerSecret: process.env.AGENT_WORKER_SECRET ?? '',
  /** Where a standalone worker reaches the API; an internal address, usually. */
  agentWorkerApiUrl: normalizeApiUrl(process.env.ORDI_API_URL ?? process.env.API_URL ?? ''),
  /** Env fallback for an API-key credential (PaaS installs without the UI step). */
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
  /** Env fallback for Codex (native OpenAI provider). */
  openaiApiKey: process.env.OPENAI_API_KEY ?? '',
};
