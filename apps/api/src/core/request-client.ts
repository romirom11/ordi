/**
 * The client a request works through, for the records it writes (plan
 * 2026-11-28-001, R19, KTD4). The auth middleware sets it for a token that
 * names a client – the ordi assistant's – and every activity record the
 * request writes as that same person carries it, so a change reads
 * "<person> via ordi assistant" without any call site passing it along.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

interface RequestClient {
  /** Whose request it is: a record written as anyone else (the system, an agent) is not "via" this client. */
  actorId: string;
  label: string;
}

const storage = new AsyncLocalStorage<RequestClient>();

export function runWithClient<T>(client: RequestClient | null, fn: () => T): T {
  return client ? storage.run(client, fn) : fn();
}

/** The client label for a record written as `actorId` in this request, or null. */
export function clientVia(actorId: string | null | undefined): string | null {
  const client = storage.getStore();
  return client && actorId && client.actorId === actorId ? client.label : null;
}
