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
 *   automation (R44). The worker's own writes for a run (its end, its
 *   comment, its status move) carry it through withRunOrigin.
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

/**
 * `fn` as work done on an agent run's behalf outside a request with its
 * token – the worker reporting the run's end, which posts its comment and
 * moves its task through the services directly: the events it publishes
 * record the run as their origin too (R44). The request's client, if any, stays.
 */
export function withRunOrigin<T>(runId: string, fn: () => T): T {
  return storage.run({ client: storage.getStore()?.client ?? null, originRunId: runId }, fn);
}

/**
 * `fn` as work that is nobody's run, inside one: what ordi learns from
 * elsewhere while a run goes on – a person's push it finds when it reads the
 * pull request for a review – is not the run's doing, and starts what it
 * would start otherwise.
 */
export function outsideRunOrigin<T>(fn: () => T): T {
  return storage.run({ client: storage.getStore()?.client ?? null, originRunId: null }, fn);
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
