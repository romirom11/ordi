/**
 * Settings → Agents → Voice (plan 2026-12-24-006, R5): the provider that
 * turns the workspace's recordings into text. What says where recordings go
 * is saved only after the provider answered with it, the key is encrypted
 * and never returned, and it never follows a changed address.
 */
import { getDb, schema, eq, and, type Database } from '@ordi/db';
import { VOICE_DEFAULT_MODEL, type AssistantVoiceInput, type VoiceProvider } from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { decrypt, encrypt } from '../../lib/crypto';
import { writeActivity } from '../../core/activity';
import { assertUpdated } from '../../core/locking';
import { checkConnection, destinationId, type VoiceConnection } from './transcription';

const { assistantVoiceSettings } = schema;
const ROW_ID = 'workspace';

type Row = typeof assistantVoiceSettings.$inferSelect;

export interface VoiceSettingsView {
  enabled: boolean;
  provider: VoiceProvider;
  baseUrl: string | null;
  model: string;
  hasKey: boolean;
  /** There is a provider to turn on. */
  connected: boolean;
  checkedAt: string | null;
  /** 0 before anyone saved the settings. */
  version: number;
}

async function loadRow(reader: Pick<Database, 'select'> = getDb().db): Promise<Row | undefined> {
  return (await reader.select().from(assistantVoiceSettings).where(eq(assistantVoiceSettings.id, ROW_ID)))[0];
}

/** OpenAI needs a key, a server of one's own an address. */
const isConnected = (c: { provider: string; baseUrl: string | null; secret: string | null }) => (c.provider === 'openai' ? !!c.secret : !!c.baseUrl);

function toView(row: Row | undefined): VoiceSettingsView {
  return {
    enabled: row?.enabled ?? false,
    provider: (row?.provider as VoiceProvider | undefined) ?? 'openai',
    baseUrl: row?.baseUrl ?? null,
    model: row?.model ?? VOICE_DEFAULT_MODEL,
    hasKey: !!row?.secret,
    connected: !!row && isConnected(row),
    checkedAt: row?.checkedAt?.toISOString() ?? null,
    version: row?.version ?? 0,
  };
}

export async function loadVoiceSettings(): Promise<VoiceSettingsView> {
  return toView(await loadRow());
}

/** What recordings are sent with, or null while transcription is off. Never leaves the API. */
export async function loadVoiceConnection(): Promise<VoiceConnection | null> {
  const row = await loadRow();
  if (!row?.enabled || !isConnected(row)) return null;
  return { provider: row.provider as VoiceProvider, baseUrl: row.baseUrl, model: row.model, secret: row.secret ? decrypt(row.secret) : null };
}

/** For everyone who may dictate: whether there is transcription, and whom their voice goes to. */
export async function voiceDestination(reader?: Pick<Database, 'select'>): Promise<{ id: string; provider: VoiceProvider; name: string } | null> {
  const row = await loadRow(reader);
  if (!row?.enabled || !isConnected(row)) return null;
  const provider = row.provider as VoiceProvider;
  return { id: destinationId({ provider, baseUrl: row.baseUrl }), provider, name: provider === 'openai' ? 'OpenAI' : new URL(row.baseUrl!).host };
}

const cleanBaseUrl = (url: string) => url.replace(/\/+$/, '').replace(/\/audio\/transcriptions$/, '');

export async function updateVoiceSettings(actor: Actor, input: AssistantVoiceInput): Promise<VoiceSettingsView> {
  const { db } = getDb();
  const row = await loadRow();
  const before = toView(row);
  if (input.version !== before.version) throw err.conflict('The voice settings changed meanwhile', before);

  const provider = input.provider ?? before.provider;
  const address = input.baseUrl === undefined ? before.baseUrl : input.baseUrl && cleanBaseUrl(input.baseUrl);
  const baseUrl = provider === 'custom' ? address : null;
  const model = input.model ?? before.model;
  // A stored key belongs to the address it was given for. Sent to another
  // one it would be read there, and nobody may read it back out of ordi.
  const moved = provider !== before.provider || baseUrl !== before.baseUrl;
  const stored = row?.secret && !moved ? row.secret : null;
  const secret = input.secret === undefined ? (stored && decrypt(stored)) : input.secret;
  const connected = isConnected({ provider, baseUrl, secret });
  // Taking the key away is never held up by the service: it switches transcription
  // off, and on again only once the service has answered without the key.
  const removing = input.secret === null && !input.enabled;
  const enabled = connected && !removing && (input.enabled ?? before.enabled);

  if (!connected) {
    // Without a key OpenAI is disconnected; anything else is an unfinished form.
    if (!removing) throw err.validation(provider === 'openai' ? 'Enter the API key of the provider' : 'Enter the address of the transcription server');
  }
  // Whoever names a part of the connection has it checked, changed or not; a switch only when it was not yet.
  const named = input.provider !== undefined || input.baseUrl !== undefined || input.model !== undefined || input.secret !== undefined;
  const checking = connected && !removing && (named || (enabled && !row?.checkedAt));
  if (checking) await checkConnection({ provider, baseUrl, model, secret });

  const set = {
    enabled, provider, baseUrl, model,
    secret: input.secret === undefined ? stored : input.secret && encrypt(input.secret),
    checkedAt: !connected || removing ? null : checking ? new Date() : row?.checkedAt ?? null,
    updatedBy: actor.userId,
  };
  return db.transaction(async (tx) => {
    // The check took a moment: whoever saved meanwhile is not written over.
    const [saved] = before.version === 0
      ? await tx.insert(assistantVoiceSettings).values({ id: ROW_ID, ...set }).onConflictDoNothing().returning()
      : await tx.update(assistantVoiceSettings).set(set)
        .where(and(eq(assistantVoiceSettings.id, ROW_ID), eq(assistantVoiceSettings.version, before.version))).returning();
    const after = toView(assertUpdated(saved, before));
    const shown = ({ enabled: on, provider: by, baseUrl: at, model: with_, hasKey }: VoiceSettingsView) => ({ enabled: on, provider: by, baseUrl: at, model: with_, hasKey });
    await writeActivity(tx, {
      entityType: 'assistant_voice_settings', entityId: ROW_ID, action: 'updated', actorId: actor.userId, actorType: actor.actorType,
      before: shown(before), after: { ...shown(after), ...(input.secret ? { keyReplaced: true } : {}) },
    });
    return after;
  });
}
