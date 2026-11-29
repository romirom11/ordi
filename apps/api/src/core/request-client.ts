/**
 * What a request carries into the records it writes (plan 2026-11-28-001,
 * R19, R41, KTD4), set by the auth middleware for the whole request:
 *
 * - the client it works through: for a token that names one – the ordi
 *   assistant's – every activity record the request writes as that same
 *   person carries it, so a change reads "<person> via ordi assistant"
 *   without any call site passing it along;
 * - the agent run its token was minted for: every event the request
 *   publishes records it as its origin, and an event a run wrote starts no
 *   automation (R44).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

interface RequestClient {
  /** Whose request it is: a record written as anyone else (the system, an agent) is not "via" this client. */
  actorId: string;
  label: string;
}

interface RequestContext {
  client: RequestClient | null;
  /** agent_runs.id of the run whose token made the request, or null. */
  originRunId: string | null;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runInRequest<T>(context: RequestContext, fn: () => T): T {
  return context.client || context.originRunId ? storage.run(context, fn) : fn();
}

/** The client label for a record written as `actorId` in this request, or null. */
export function clientVia(actorId: string | null | undefined): string | null {
  const client = storage.getStore()?.client;
  return client && actorId && client.actorId === actorId ? client.label : null;
}

/** The agent run this request was made for, or null: a person's, a connected client's, or ordi's own work. */
export function originRunId(): string | null {
  return storage.getStore()?.originRunId ?? null;
}
