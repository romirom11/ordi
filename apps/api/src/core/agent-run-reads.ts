/**
 * ORD-74: what an agent run reads back from ordi carries no pasted secret.
 *
 * ORD-57 takes passwords, keys and tokens people paste into a task out of
 * the brief ordi writes for a run (domains/agents/pasted-secrets.ts). The
 * run then reads the same task through the ordi tools – get_task and its
 * comment pages, search, get_kb_page – and those answers come from this API.
 * For a request made with a run's token (api_tokens.purpose = 'run'), the
 * people-written text of those answers is redacted the same way. A person,
 * the assistant (which acts as its person) and personal or external clients
 * keep reading the real text.
 *
 * The other direction: a run that writes the marker back – update_task with
 * the text it read, update_kb_page with the page – would store the marker
 * over the real secret. Such a write is refused, whichever route it goes to,
 * so the stored value survives; the agent is told to leave that text alone.
 */
import type { Context, MiddlewareHandler } from 'hono';
import { getDb, schema, eq } from '@ordi/db';
import type { AppEnv } from '../context';
import { isMutatingMethod } from './rbac';
import { findPastedSecrets, redactPastedSecrets, PASTED_SECRET_MARKER } from '../domains/agents/pasted-secrets';

/** The answers the ordi tools read people's text from, relative to /api/v1. */
const READ_ROUTES = [
  /^\/tasks\/[^/]+$/, // get_task, and the read-back after a write
  /^\/tasks\/[^/]+\/comments$/, // get_task's comment pages
  /^\/search$/, // search, find_kb_page
  /^\/pages\/[^/]+$/, // get_kb_page
];

/** Fields that hold what people wrote: a plain string, or a rich-text document. */
const TEXT_KEYS = new Set(['title', 'description', 'body', 'question']);

type Json = unknown;
type Node = { type?: unknown; text?: unknown; content?: unknown };

const isTextNode = (n: unknown): n is Node & { text: string } =>
  !!n && typeof n === 'object' && (n as Node).type === 'text' && typeof (n as Node).text === 'string';

/**
 * A rich-text document with its pasted secrets removed. Consecutive text
 * nodes are read as one string, so a value set apart in a mark
 * ("password: `hunter2…`") is still seen after its label; a run that holds a
 * secret becomes one plain text node, its marks dropped.
 */
export function redactDoc(node: Json): Json {
  if (Array.isArray(node)) return node.map(redactDoc);
  if (!node || typeof node !== 'object') return node;
  const n = node as Node;
  if (!Array.isArray(n.content)) return node;
  const content: unknown[] = [];
  let run: (Node & { text: string })[] = [];
  const flush = () => {
    if (!run.length) return;
    const joined = run.map((t) => t.text).join('');
    if (findPastedSecrets(joined).length) content.push({ type: 'text', text: redactPastedSecrets(joined) });
    else content.push(...run);
    run = [];
  };
  for (const child of n.content) {
    if (isTextNode(child)) { run.push(child); continue; }
    flush();
    content.push(redactDoc(child));
  }
  flush();
  return { ...n, content };
}

/** The response with every people-written field redacted, at any depth. */
export function redactForRun(value: Json): Json {
  if (Array.isArray(value)) return value.map(redactForRun);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (TEXT_KEYS.has(k) && typeof v === 'string') out[k] = redactPastedSecrets(v);
    else if (TEXT_KEYS.has(k) && v && typeof v === 'object' && Array.isArray((v as Node).content)) out[k] = redactDoc(v);
    else out[k] = redactForRun(v);
  }
  return out;
}

/** Whether the request's token is an agent run's own. */
async function isRunToken(c: Context<AppEnv>): Promise<boolean> {
  const tokenId = c.get('actor')?.apiTokenId;
  if (!tokenId) return false;
  const { db } = getDb();
  const [token] = await db.select({ purpose: schema.apiTokens.purpose }).from(schema.apiTokens).where(eq(schema.apiTokens.id, tokenId));
  return token?.purpose === 'run';
}

/** The path below /api/v1, where the routes above are written. */
const apiPath = (path: string) => path.replace(/^\/api\/v1(?=\/)/, '');

export const agentRunReads: MiddlewareHandler<AppEnv> = async (c, next) => {
  const mutating = isMutatingMethod(c.req.method);
  if (!mutating && !(c.req.method === 'GET' && READ_ROUTES.some((r) => r.test(apiPath(c.req.path))))) return next();
  if (!(await isRunToken(c))) return next();

  if (mutating) {
    const raw = await c.req.raw.clone().text().catch(() => '');
    if (raw.includes(PASTED_SECRET_MARKER)) {
      return c.json({ error: { code: 'domain_rule', message:
        `This write contains "${PASTED_SECRET_MARKER}", the mark ordi put where it took a pasted secret out of what you read. `
        + 'Writing it back would replace the real value, so nothing was saved. Leave that text out of the write: change only the other fields, '
        + 'or, if the text itself must change, report needs_input and ask a person to move the secret into a project secret first.' } }, 422);
    }
    return next();
  }

  await next();
  if (!c.res.ok || !c.res.headers.get('content-type')?.includes('application/json')) return;
  const body = await c.res.json();
  const headers = new Headers(c.res.headers);
  headers.delete('content-length');
  c.res = new Response(JSON.stringify(redactForRun(body)), { status: c.res.status, headers });
};
