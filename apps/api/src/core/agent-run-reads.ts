/**
 * ORD-74: what an agent run reads back from ordi carries no pasted secret.
 *
 * ORD-57 takes passwords, keys and tokens people paste into a task out of
 * the brief ordi writes for a run (domains/agents/pasted-secrets.ts). The
 * run then reads the same task through the ordi tools – get_task and its
 * comment pages, search, get_kb_page, a publication's comments in
 * get_content – and those answers come from this API.
 * For a request made with a run's token (api_tokens.purpose = 'run'), the
 * people-written text of those answers is redacted the same way. A person,
 * the assistant (which acts as its person) and personal or external clients
 * keep reading the real text. A turn held in a messenger (api_tokens.restriction)
 * is covered on every route and in every text rather than these: no secret
 * ever reaches a messenger (plan 2026-12-24-006).
 *
 * The other direction: a run that writes the marker back – update_task with
 * the text it read, update_kb_page with the page – would store the marker
 * over the real secret. Such a write is refused, whichever route it goes to,
 * so the stored value survives; the agent is told to leave that text alone.
 * A call the run's confirm policy turns into a proposal is refused the same
 * way before it is stored (domains/agents/proposals.ts), since it runs later
 * with an approver's token.
 *
 * upsert_task compares a fingerprint of the task it reads (GET /tasks, so
 * redacted here) with the one it stored at its last write. Only a task whose
 * text holds a pasted secret reads differently, and the difference is the
 * safe one: upsert takes the task for edited in ordi and asks for force (or,
 * under the confirm policy, a person's approval) instead of overwriting.
 */
import type { Context, MiddlewareHandler } from 'hono';
import { getDb, schema, eq } from '@ordi/db';
import type { AppEnv } from '../context';
import { isMutatingMethod } from './rbac';
import { docToText, textToDoc } from '@ordi/shared';
import { findPastedSecrets, redactPastedSecrets, PASTED_SECRET_MARKER } from '../domains/agents/pasted-secrets';
import { peekBody } from './request-body';

/**
 * Every answer a run's tools read people's text from, relative to /api/v1,
 * whatever the method: a write answers with the record it stored.
 */
const COVERED_ROUTES: RegExp[] = [
  /^\/tasks(?:\/.*)?$/, // list_tasks, get_task and its comment pages, update_task_status, the answer of every task write
  /^\/me\/tasks$/, // list_my_tasks
  /^\/me\/questions\/answered$/, // list_answered: the question and the answering comment
  /^\/search$/, // search, find_kb_page
  /^\/spaces\/[^/]+\/pages$/, // list_kb_pages: the titles
  /^\/pages\/[^/]+$/, // get_kb_page, update_kb_page
  /^\/content\/items\/[^/]+\/comments$/, // get_content: a publication's comments
];

/** Fields that hold what people wrote: a plain string, or a rich-text document. */
const TEXT_KEYS = new Set(['title', 'description', 'body', 'question']);

/** What a run is told when it writes the marker back. */
export const MARKER_WRITE_REFUSAL = `This write contains "${PASTED_SECRET_MARKER}", the mark ordi put where it took a pasted secret out of what you read. `
  + 'Writing it back would replace the real value, so nothing was saved. Leave that text out of the write: change only the other fields, '
  + 'or, if the text itself must change, report needs_input and ask a person to move the secret into a project secret first.';

type Json = unknown;
const isDoc = (v: unknown): boolean => !!v && typeof v === 'object' && Array.isArray((v as { content?: unknown }).content);

/**
 * A rich-text document with its pasted secrets removed. It is read as one
 * text, line breaks and paragraphs included, exactly as the brief and the
 * ordi tools read it (docToText), so "password:" on one line and the value
 * on the next is seen. A document that holds a secret comes back rebuilt
 * from the redacted text (textToDoc gives that text back through
 * docToText); one that holds none is left as it is.
 */
export function redactDoc(doc: Json): Json {
  const text = docToText(doc);
  if (!findPastedSecrets(text).length) return doc;
  return textToDoc(redactPastedSecrets(text));
}

/**
 * The response with every people-written field redacted, at any depth. With
 * `everything`, whatever field a text is in: a note, a lead's summary, a
 * custom field, which is read with its name ("portal_password"). Ids, links
 * and dates read as no secret and stay.
 */
export function redactForRun(value: Json, opts: { everything?: boolean } = {}): Json {
  if (Array.isArray(value)) return value.map((v) => redactOne(v, !!opts.everything, opts));
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = opts.everything && k === 'customFields' && v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).map(([name, item]) => [name, redactNamed(name, item, opts)]))
      : redactOne(v, !!opts.everything || TEXT_KEYS.has(k), opts);
  }
  return out;
}

/** A value whose field says what it is: "password: 1234" is a secret where "1234" is not. */
function redactNamed(name: string, v: Json, opts: { everything?: boolean }): Json {
  if (typeof v !== 'string' && typeof v !== 'number') return redactOne(v, true, opts);
  const label = `${name.replace(/[_-]+/g, ' ')}: `;
  const clean = redactPastedSecrets(`${label}${v}`);
  if (clean === `${label}${v}`) return v;
  return clean.startsWith(label) ? clean.slice(label.length) : PASTED_SECRET_MARKER;
}

function redactOne(v: Json, isText: boolean, opts: { everything?: boolean }): Json {
  if (isText && typeof v === 'string') return redactPastedSecrets(v);
  if (isText && isDoc(v)) return redactDoc(v);
  return redactForRun(v, opts);
}

/** Whether a run's write carries the marker. Only text bodies are read: an upload is never decoded. */
async function writesMarker(c: Context<AppEnv>): Promise<boolean> {
  const type = (c.req.header('content-type') ?? '').toLowerCase();
  if (type && !type.includes('json') && !type.startsWith('text/')) return false;
  return new TextDecoder().decode(await peekBody(c)).includes(PASTED_SECRET_MARKER);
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
  const messenger = !!c.get('actor')?.restriction;
  const covered = (mutating || c.req.method === 'GET') && (messenger || COVERED_ROUTES.some((r) => r.test(apiPath(c.req.path))));
  if (!mutating && !covered) return next();
  if (!messenger && !(await isRunToken(c))) return next();
  if (mutating && await writesMarker(c)) return c.json({ error: { code: 'domain_rule', message: MARKER_WRITE_REFUSAL } }, 422);

  await next();
  if (!covered) return;
  if (!c.res.ok || !c.res.headers.get('content-type')?.includes('application/json')) return;
  const body = await c.res.json();
  const headers = new Headers(c.res.headers);
  headers.delete('content-length');
  c.res = new Response(JSON.stringify(redactForRun(body, { everything: messenger })), { status: c.res.status, headers });
};
