import type { Publisher } from './types';
import { telegram } from './telegram';

/** The networks ordi publishes to by itself, by network kind. Another network is one more entry here. */
const PUBLISHERS: Record<string, Publisher> = { telegram };

export const publisherFor = (kind: string | undefined): Publisher | null => (kind ? PUBLISHERS[kind] ?? null : null);
