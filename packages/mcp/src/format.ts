/**
 * What every tool response passes through on its way to the model: the scrub
 * of keys that carry nothing actionable (or must never leak), the decode of
 * HTML entities on the way in, and the failure text. Shared by the catalog in
 * server.ts and the project/task tools in tasks.ts.
 */
import { docToText } from '@ordi/shared';
import { OrdiApiError } from './client';

/**
 * Keys stripped from every tool response before it reaches the model.
 * Optimistic-locking counters and soft-delete markers carry nothing a model
 * can act on, and portalToken is a capability URL secret that must never end
 * up in an agent's context window.
 *
 * `version` is the exception a tool can ask back: an agent that edits a task
 * has to send the version it read, or it cannot be told apart from one writing
 * over somebody's hand edit (see `keep`).
 */
const NOISE_KEYS = new Set([
  'version', 'deletedAt', 'deleted_at', 'templateSourceId', 'template_source_id',
  'portalToken', 'portal_token', 'searchVector', 'search_vector',
]);

const NOTHING: ReadonlySet<string> = new Set();

export function scrub(value: unknown, keep: ReadonlySet<string> = NOTHING): unknown {
  if (Array.isArray(value)) return value.map((v) => scrub(v, keep));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([k]) => keep.has(k) || !NOISE_KEYS.has(k))
      .map(([k, v]) => [k, scrub(v, keep)]));
  }
  return value;
}

/**
 * Agents frequently paste HTML-escaped text ("Co-founder &amp; CEO") scraped
 * from web pages. Stored verbatim it renders escaped in the UI, so every
 * string argument of the write tools is decoded once at this boundary.
 * Applied recursively to plain objects/arrays; non-strings pass through.
 */
export function decodeEntities<T>(value: T): T {
  if (typeof value === 'string') {
    return value
      .replace(/&(amp|lt|gt|quot|#0?39|apos|nbsp);/g, (m) => (
        { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#039;': "'", '&apos;': "'", '&nbsp;': ' ' }[m] ?? m
      )) as unknown as T;
  }
  if (Array.isArray(value)) return value.map(decodeEntities) as unknown as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => [k, decodeEntities(v)])) as unknown as T;
  }
  return value;
}

/**
 * Embedded images travel through body text as the `![name](url)` lines
 * docToText emits. A stored document holds a root-relative signed path
 * (PRD §14.5) that only a browser on the instance origin can resolve, so a
 * read rewrites the marker to an absolute url the agent can actually fetch,
 * and a write strips that origin off again – the stored document must stay
 * domain-independent. Only whole image markers are touched; ordinary text and
 * links pass through unchanged.
 */
const IMAGE_MARKER = /!\[([^\]]*)\]\(([^)\s]+)\)/g;

export function absolutizeImageSrcs(text: string, origin: string): string {
  return text.replace(IMAGE_MARKER, (marker, alt: string, src: string) => (
    src.startsWith('/') && !src.startsWith('//') ? `![${alt}](${origin}${src})` : marker
  ));
}

export function relativizeImageSrcs(text: string, origin: string): string {
  return text.replace(IMAGE_MARKER, (marker, alt: string, src: string) => (
    src.startsWith(`${origin}/`) ? `![${alt}](${src.slice(origin.length)})` : marker
  ));
}

export interface TextOptions {
  /** Response keys to keep despite being scrubbed by default, e.g. `version`. */
  keep?: readonly string[];
}

/**
 * The tool result as compact JSON. Indentation only costs context: a client
 * spills a result past its size limit into a file, and the agent then loses
 * the ids and cursors it needed from it.
 */
export function text(data: unknown, opts?: TextOptions) {
  const keep = opts?.keep?.length ? new Set(opts.keep) : NOTHING;
  return { content: [{ type: 'text' as const, text: JSON.stringify(scrub(data, keep)) }] };
}

/**
 * What each API error code means for the caller and what to do about it. The
 * model only ever sees the tool text, so the recovery has to be in it: a
 * version conflict that reads "409" gets retried verbatim, one that names the
 * re-read does not.
 */
const HINTS: Record<string, string> = {
  version_conflict: 'The record was changed in ordi after you read it – read it again (get_task) and re-apply your change on top of the current version instead of overwriting it.',
  forbidden: 'The API token lacks the permission this call needs; the token scope (or the project role of its owner) has to be widened in ordi.',
  not_found: 'The id does not exist, was deleted, or the token cannot see it – list_projects / list_tasks show what is reachable.',
  validation_error: 'The arguments did not pass validation; fix the field named above and call again.',
  internal_error: 'ordi failed on its side, not because of these arguments. Try once more; if it fails again, tell the person, since a workspace admin will find the cause in the api logs.',
};

/** Longest a single field message, and the whole field list, may run in the tool text. */
const FIELD_MESSAGE_MAX = 160;
const FIELDS_TEXT_MAX = 800;

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/**
 * Which fields a validation error is about. The API answers a failed request
 * schema with zod's flattened error, `{ formErrors, fieldErrors }`, under a
 * bare "Validation failed"; without the fields the hint below has nothing to
 * point at. Hand-written refusals name their field as `{ field }`. The list is
 * bounded so a request that fails on every field does not flood the context.
 */
export function validationFieldsText(details: unknown): string {
  if (!details || typeof details !== 'object') return '';
  const { formErrors, fieldErrors, field } = details as { formErrors?: unknown; fieldErrors?: unknown; field?: unknown };
  const parts: string[] = [];
  if (fieldErrors && typeof fieldErrors === 'object') {
    for (const [name, messages] of Object.entries(fieldErrors as Record<string, unknown>)) {
      const list = (Array.isArray(messages) ? messages : [messages]).filter((m): m is string => typeof m === 'string');
      parts.push(list.length ? `${name}: ${clip(list.join(', '), FIELD_MESSAGE_MAX)}` : name);
    }
  }
  if (Array.isArray(formErrors)) {
    for (const message of formErrors) if (typeof message === 'string') parts.push(clip(message, FIELD_MESSAGE_MAX));
  }
  if (!parts.length && typeof field === 'string') parts.push(`field: ${field}`);
  if (!parts.length) return '';
  let out = '';
  for (const [i, part] of parts.entries()) {
    const next = out ? `${out}; ${part}` : part;
    if (next.length > FIELDS_TEXT_MAX) return out ? `${out}; and ${parts.length - i} more` : clip(next, FIELDS_TEXT_MAX);
    out = next;
  }
  return out;
}

export function toolErrorText(e: unknown): string {
  if (e instanceof OrdiApiError) {
    const hint = HINTS[e.code];
    const current = (e.details as { version?: unknown } | undefined)?.version;
    const version = e.code === 'version_conflict' && typeof current === 'number' ? ` Current version: ${current}.` : '';
    const fields = e.code === 'validation_error' ? validationFieldsText(e.details) : '';
    return `[${e.code}] ${e.message}${fields ? ` (${fields})` : ''}.${version}${hint ? ` ${hint}` : ''}`;
  }
  return e instanceof Error ? e.message : String(e);
}

/**
 * The same failure for a person: toolErrorText without the code in front and
 * the advice to a model behind it.
 */
export function toolErrorReason(failure: string): string {
  let reason = failure.replace(/^\[[a-z_]+\] /, '');
  for (const hint of Object.values(HINTS)) if (reason.endsWith(` ${hint}`)) reason = reason.slice(0, -hint.length - 1);
  return reason.replace(/ Current version: \d+\.$/, '').replace(/([.!?])\.$/, '$1').trim();
}

export function wrap<T>(fn: () => Promise<T>, opts?: TextOptions) {
  return fn()
    .then((data) => text(data, opts))
    .catch((e: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: toolErrorText(e) }] }));
}

/**
 * The project description column holds a tiptap doc serialized as JSON; older
 * rows hold plain text. Either way an agent reads plain text.
 */
export function projectDescriptionText(raw: unknown): string {
  if (raw == null || raw === '') return '';
  if (typeof raw === 'object') return docToText(raw);
  const value = String(raw);
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === 'object') return docToText(parsed);
  } catch { /* legacy plain text */ }
  return value;
}
