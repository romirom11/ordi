/**
 * Runtime adapters (plan 2026-09-05-001, KTD3). One interface hides how a
 * model harness is driven: Claude Code through the Agent SDK today, Codex
 * later. The worker only ever sees events and an outcome.
 */
import { isAllowedSecretVariable, type AgentCredentialProvider, type AgentRuntime } from '@ordi/shared';

export interface RuntimeCredential {
  provider?: AgentCredentialProvider;
  kind: 'api_key' | 'subscription';
  secret: string;
  /** Custom OpenAI-compatible base URL (Codex). Null/undefined = native provider. */
  baseUrl?: string | null;
  /**
   * Called with the new secret when the runtime rotated the credential during
   * a call – a Codex subscription whose tokens were refreshed (ORD-70). It
   * must replace the stored secret: the old refresh token is spent.
   */
  onRotated?: (secret: string) => Promise<void>;
}

/** An MCP server the runtime may load – always ordi or the connector gateway. */
export interface RuntimeMcpServer {
  type: 'http';
  url: string;
  headers: Record<string, string>;
  /**
   * Claude Code: every tool of the server in the prompt from turn 1, none
   * behind tool search. Runs leave it unset (ORD-65): ordi marks the tools to
   * load up front itself (runMcpServers in workers/agent-runs.ts).
   */
  alwaysLoad?: boolean;
}

export interface RuntimeRunInput {
  /** The task brief. */
  prompt: string;
  /** Rules of engagement appended to the harness's own system prompt. */
  systemAppend: string;
  /**
   * The run's own checkout, where the harness starts. No other run uses it
   * at the same time (except two agents on one task), so ending the run also
   * ends unmarked processes still working inside it (ORD-62).
   */
  cwd: string;
  /** Home for the harness's own state, kept per task so a later run can resume the session. */
  configDir: string;
  credential: RuntimeCredential;
  /**
   * Extra environment for the run: the project secrets the agent may use.
   * Added after the runtime's own variables and never replacing one of them.
   */
  extraEnv?: Record<string, string>;
  model?: string | null;
  mcpServers: Record<string, RuntimeMcpServer>;
  maxTurns: number;
  maxBudgetUsd?: number | null;
  /** Runtime session to continue (follow-up runs). */
  resume?: string | null;
  allowedTools: string[];
  disallowedTools: string[];
  /**
   * False: the harness offers none of its own tools (files, shell, web),
   * only the MCP servers – conversation and automation runs (plan
   * 2026-11-28-001, R13). Absent means the harness's usual set.
   */
  builtInTools?: boolean;
  /**
   * False: the run ends with free text instead of the structured task
   * report. Absent means the report (task runs).
   */
  structuredReport?: boolean;
  /**
   * True: a review of somebody's code (plan 2026-12-24-001, R15). The harness
   * offers Read, Glob and Grep inside `cwd` and nothing else, no MCP server,
   * nothing of the repository's own settings, and `systemAppend` is the whole
   * system prompt. The answer comes back as `outcome.structured`. Claude
   * Code only.
   */
  readOnly?: boolean;
  /**
   * The schema the structured report follows, when it is not the task
   * report's: an automation's (AUTOMATION_REPORT_SCHEMA). Claude Code only.
   */
  reportSchema?: Record<string, unknown>;
  /**
   * True: the text the model is writing streams as `partial` events while
   * it writes (an assistant conversation, where a person watches the answer
   * come). Absent: only whole messages.
   */
  streamText?: boolean;
  /**
   * How long the run may go on after its report before the adapter stops it
   * and ends with the report: a background command or a re-armed Monitor
   * keeps the session open until it ends. Default REPORT_GRACE_MS.
   */
  reportGraceMs?: number;
  signal: AbortSignal;
  onEvent: (event: RuntimeEvent) => void | Promise<void>;
}

/**
 * Add a run's extra variables to a runtime environment without letting one
 * replace what the runtime set itself (PATH, HOME, the credential …). Secret
 * names are checked when they are saved; this is the second guard.
 */
export function withExtraEnv(base: Record<string, string>, extra: Record<string, string> | undefined): Record<string, string> {
  if (!extra) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    // The same rule the secret was saved under, checked again where it matters.
    if (k in out || !isAllowedSecretVariable(k)) continue;
    out[k] = v;
  }
  return out;
}

export type RuntimeEvent =
  | { type: 'init'; sessionId: string; model: string; mcpServers: { name: string; status: string }[] }
  | { type: 'assistant'; text: string; toolUses: { id: string; name: string; input: unknown }[] }
  /** The message being written so far (streamText), at most every PARTIAL_FLUSH_MS; the whole message follows as `assistant`. */
  | { type: 'partial'; text: string }
  | { type: 'tool_use'; toolUseId: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string | null; text: string; isError: boolean }
  | { type: 'rate_limit'; status: string; resetsAt: number | null; limitType: string | null }
  | { type: 'log'; message: string };

export interface RuntimeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  costUsd: number;
  turns: number;
  durationMs: number;
}

/** What the agent said it did, parsed from its structured final answer. */
export interface RuntimeReport {
  status: 'done' | 'needs_input' | 'blocked';
  /** For the task comment: what changed and why. */
  summary: string;
  /** For the pull request: what was run or clicked to prove the change. */
  verification: string | null;
  /** For the pull request: what breaks if the change is wrong, where to look first. */
  risks: string | null;
  prUrl: string | null;
  branch: string | null;
  question: string | null;
}

/**
 * Why a run stopped, read from the provider's own codes rather than its
 * wording (ORD-60): Claude's result subtypes, Codex's errors.
 */
export type RuntimeFailure = 'max_turns' | 'max_budget' | 'rate_limit' | 'session_lost';

export const RUNTIME_FAILURES: readonly RuntimeFailure[] = ['max_turns', 'max_budget', 'rate_limit', 'session_lost'];

export interface RuntimeOutcome {
  status: 'succeeded' | 'failed' | 'rate_limited' | 'needs_input';
  /** The provider's reason when it gave one; absent or null when it did not (an unknown error). */
  failure?: RuntimeFailure | null;
  sessionId: string | null;
  report: RuntimeReport | null;
  /**
   * The structured answer as the runtime gave it, for a run whose schema is
   * its own (readOnly): `report` holds only the task report's fields. Absent
   * from a worker or a runtime that does not know it.
   */
  structured?: unknown;
  /** Free text: the final assistant message or the error. */
  message: string;
  error: string | null;
  usage: RuntimeUsage;
  /** Epoch ms when a rate-limited run may retry, when the runtime said so. */
  retryAt: number | null;
}

export interface RuntimeAdapter {
  readonly runtime: AgentRuntime;
  /** Whether the harness can be started on this host at all. */
  available(): Promise<{ ok: boolean; version: string | null; error: string | null }>;
  run(input: RuntimeRunInput): Promise<RuntimeOutcome>;
  /** A minimal call proving a credential works; never touches a task. */
  verify(credential: RuntimeCredential, opts: { configDir: string; model?: string | null; signal?: AbortSignal }): Promise<{ ok: boolean; error: string | null; model: string | null }>;
  /**
   * A short English kebab-case slug for a branch name, from the task title
   * and description in whatever language they are written. Null when the
   * runtime cannot answer; the caller falls back to transliteration.
   */
  suggestBranchSlug(input: { title: string; description: string; credential: RuntimeCredential; configDir: string; signal?: AbortSignal }): Promise<string | null>;
  /**
   * A short title for an assistant conversation from its first exchange, in
   * the language it is written in (plan 2026-11-28-001, R21). Optional: a
   * runtime without it leaves conversations untitled, and the panel shows
   * the first message instead.
   */
  suggestConversationTitle?(input: { message: string; answer: string; credential: RuntimeCredential; configDir: string; signal?: AbortSignal }): Promise<string | null>;
}

export class RuntimeUnavailableError extends Error {
  constructor(runtime: AgentRuntime) {
    super(`Runtime ${runtime} is not available yet`);
    this.name = 'RuntimeUnavailableError';
  }
}

/** JSON schema the agent's final answer must satisfy (R25, R31). */
export const AGENT_REPORT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'summary'],
  properties: {
    status: { type: 'string', enum: ['done', 'needs_input', 'blocked'] },
    summary: { type: 'string', description: 'Two to five sentences on what was done and why, for the task comment. About the change, not the session.' },
    verification: { type: ['string', 'null'], description: 'For the pull request: what was actually run or clicked to prove the change works, and the outcome – commands, test counts, pages opened. Null when nothing was verified.' },
    risks: { type: ['string', 'null'], description: 'For the pull request: what breaks if the change is wrong, and what a reviewer should look at first. Null when there is nothing to flag.' },
    prUrl: { type: ['string', 'null'], description: 'The pull request url when one was opened.' },
    branch: { type: ['string', 'null'], description: 'The branch that carries the change.' },
    question: { type: ['string', 'null'], description: 'When status is needs_input: the question for the task author.' },
  },
} as const;

/**
 * An automation run's report (plan 2026-11-28-001, R14, R37): what its owner
 * reads in their Inbox. The task report's pull-request fields do not apply.
 */
export const AUTOMATION_REPORT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'summary'],
  properties: {
    status: { type: 'string', enum: ['done', 'needs_input', 'blocked'], description: 'done when the job is done, including when it found nothing to do; needs_input or blocked only when it could not be done without a person.' },
    summary: { type: 'string', description: 'What the run did and found, for the automation\'s owner to read in their Inbox: brief, in Markdown, each record linked to its ordi page as the rules say.' },
    question: { type: ['string', 'null'], description: 'When status is needs_input: the one question that unblocks the job. Null otherwise.' },
  },
} as const;

export function parseReport(value: unknown): RuntimeReport | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const status = v.status;
  if (status !== 'done' && status !== 'needs_input' && status !== 'blocked') return null;
  return {
    status,
    summary: typeof v.summary === 'string' ? v.summary : '',
    verification: typeof v.verification === 'string' && v.verification.trim() ? v.verification : null,
    risks: typeof v.risks === 'string' && v.risks.trim() ? v.risks : null,
    prUrl: typeof v.prUrl === 'string' && v.prUrl ? v.prUrl : null,
    branch: typeof v.branch === 'string' && v.branch ? v.branch : null,
    question: typeof v.question === 'string' && v.question ? v.question : null,
  };
}
