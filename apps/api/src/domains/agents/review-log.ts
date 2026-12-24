/**
 * What the run log of a review keeps (plan 2026-12-24-001, R14-R16).
 *
 * Everyone on the project reads the log, and some of them have no access to
 * the repository, which may also hold secrets. So the log says which file was
 * read or what was searched for, and never what was found there. The answer
 * is in the `result` event, without anything that looks like a secret.
 *
 * Pure, so the worker and the API share it, as private-tools.ts: the worker
 * does not send what the API would not keep, and the API applies it again.
 */
import { redactPastedSecrets } from './pasted-secrets';

export const REVIEW_RESULT_TEXT = 'Not recorded: what a review reads stays out of the log';

/** Of a reading tool's arguments: where it looked and for what. */
const SHOWN: Record<string, readonly string[]> = {
  Read: ['file_path', 'offset', 'limit'],
  Glob: ['pattern', 'path'],
  Grep: ['pattern', 'path', 'glob', 'type', 'output_mode'],
};
/** Ids that tie events together: they are no text, and stay as they are. */
const IDS = ['toolUseId', 'toolUses', 'sessionId'] as const;

/** Every string of a value without what looks like a password or a key. */
export function withoutPastedSecrets<T>(value: T): T {
  if (typeof value === 'string') return redactPastedSecrets(value) as T;
  if (Array.isArray(value)) return value.map((v) => withoutPastedSecrets(v)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, withoutPastedSecrets(v)])) as T;
  }
  return value;
}

export function reviewLogPayload(type: string, payload: Record<string, unknown>): Record<string, unknown> {
  if (type === 'tool_result') return { toolUseId: payload.toolUseId ?? null, text: REVIEW_RESULT_TEXT, isError: payload.isError === true };
  let kept = payload;
  if (type === 'tool_use') {
    const input = payload.input && typeof payload.input === 'object' ? payload.input as Record<string, unknown> : {};
    // Any other tool is refused, or carries the answer itself: its name is enough.
    const shown = SHOWN[String(payload.name)] ?? [];
    kept = { ...payload, input: Object.fromEntries(shown.filter((k) => input[k] !== undefined).map((k) => [k, input[k]])) };
  }
  return { ...withoutPastedSecrets(kept), ...Object.fromEntries(IDS.filter((k) => k in payload).map((k) => [k, payload[k]])) };
}
