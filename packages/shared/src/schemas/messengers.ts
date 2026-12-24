/**
 * The assistant in messengers (plan 2026-12-24-006): the workspace's bot and
 * a person's own linked account. A bot's token goes in and never comes back.
 */
import { z } from 'zod';

export const MESSENGER_PROVIDERS = ['telegram', 'slack'] as const;
export type MessengerProvider = (typeof MESSENGER_PROVIDERS)[number];
/** What the messenger calls itself, the same in every language. */
export const MESSENGER_NAMES: Record<MessengerProvider, string> = { telegram: 'Telegram', slack: 'Slack' };

export const MESSENGER_MODES = ['polling', 'webhook'] as const;
export type MessengerMode = (typeof MESSENGER_MODES)[number];

/** How long a link code lives, and what it is made of: no letter that reads as another. */
export const MESSENGER_CODE_MINUTES = 10;
export const MESSENGER_CODE_LENGTH = 10;

export const messengerConnectInputSchema = z.object({
  token: z.string().trim().regex(/^\d{5,20}:[A-Za-z0-9_-]{30,80}$/, 'This does not look like a bot token. Copy the whole line @BotFather gave you, for example 123456789:AAE…'),
  mode: z.enum(MESSENGER_MODES).default('polling'),
});
export type MessengerConnectInput = z.infer<typeof messengerConnectInputSchema>;

/** What the assistant needs of the Slack app, beside what its notifications and /ordi do. */
export const SLACK_ASSISTANT_SCOPES = ['chat:write', 'im:history'] as const;
/** Without it everything works but voice clips. */
export const SLACK_VOICE_SCOPE = 'files:read';

export const messengerModeInputSchema = z.object({ mode: z.enum(MESSENGER_MODES) });
export const messengerSettingsInputSchema = z.object({ showAmounts: z.boolean() });

/** What the person chooses about their own linked account. */
export const messengerLinkPatchSchema = z.object({ suggestions: z.boolean() });

/**
 * ok: it answers. conflict: another installation reads the same bot's
 * messages. refused: the messenger no longer takes the token, or refuses the
 * webhook. unreachable: no answer from the messenger.
 */
export type MessengerHealth = 'ok' | 'conflict' | 'refused' | 'unreachable';

export interface MessengerConnectionView {
  provider: MessengerProvider;
  bot: { name: string; username: string; url: string };
  mode: MessengerMode;
  health: MessengerHealth;
  /** What the messenger said, without anything secret in it. */
  lastError: string | null;
  lastErrorAt: string | null;
  /** When it last answered. */
  lastSeenAt: string | null;
  /** How many people have linked their account. */
  linkedPeople: number;
  connectedAt: string;
}

/** The Slack app connected in Settings → Integrations, as far as the assistant needs to know it. */
export interface SlackAppView {
  teamName: string;
  /** Scopes the assistant needs and the app has not been given. */
  missingScopes: string[];
  /** False: ordi has no signing secret, so it can believe nothing Slack sends. */
  signed: boolean;
  /** When a direct message, and a press of a button, last came from Slack. Null: never, so the app's settings may lack them. */
  messagesSeenAt: string | null;
  pressesSeenAt: string | null;
  /** The app's own settings at Slack. */
  settingsUrl: string;
}

export interface MessengersSettingsView {
  telegram: MessengerConnectionView | null;
  /** The assistant in Slack, when it is switched on. */
  slack: MessengerConnectionView | null;
  /** Null: no Slack app is connected in Settings → Integrations. */
  slackApp: SlackAppView | null;
  /** The settings the Slack app should have, to paste at Slack. */
  slackManifest: string;
  showAmounts: boolean;
  /** Where a webhook would go; null when this ordi has no public https address. */
  webhookUrl: string | null;
}

export interface MyMessengerView {
  provider: MessengerProvider;
  bot: { name: string; username: string; url: string };
  link: {
    name: string; username: string | null; linkedAt: string;
    /** ordi's suggestions are sent there too, as the day's places are given out. */
    suggestions: boolean;
  } | null;
  /** Whether amounts of money may be shown there. */
  amounts: boolean;
}

export interface MessengerLinkCodeView { code: string; url: string; expiresAt: string }
