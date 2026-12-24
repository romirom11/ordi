/**
 * What ordi needs of a network to publish to it by itself (plan 2026-12-24-004,
 * U5). The delivery engine (../deliveries.ts) owns when, once and what is
 * recorded; a publisher only knows its network: whether a channel can be
 * posted to, which requests a snapshot takes, and how one request ended.
 */
import type { ContentSnapshot } from '../items';

export interface ChannelInfo {
  chatId: string;
  title: string;
  username: string | null;
  botUsername: string;
}

/** A pinned file of the snapshot, as the library keeps it. */
export interface PublishFile { fileKey: string; filename: string; mime: string; size: number }

/** Why the network would refuse a publication, before anything is sent. */
export type PublishProblem =
  | { code: 'type'; type: string }
  | { code: 'part_too_long'; part: number; length: number; limit: number }
  | { code: 'too_many_media'; count: number; limit: number }
  | { code: 'mixed_media' }
  | { code: 'file_missing' }
  | { code: 'file_too_big'; filename: string; limitMb: number }
  | { code: 'media_too_big'; limitMb: number }
  | { code: 'empty' };

/** One request: everything in it appears in the channel together, or nothing does. */
export interface PublishStep { method: string; text: string; files: Array<PublishFile & { as: 'photo' | 'video' | 'animation' | 'document' }> }

export interface SentMessage { id: string; url: string | null }

/**
 * How a request ended. `retry` and `refused` are only for what certainly did
 * not reach the channel; anything in doubt is `unknown`.
 */
export type SendResult =
  | { ok: true; messages: SentMessage[] }
  | { ok: false; kind: 'retry'; afterSeconds: number | null; error: string }
  | { ok: false; kind: 'refused'; error: string }
  | { ok: false; kind: 'unknown'; error: string };

export interface Publisher {
  /** Checks that the credential posts to the channel, and says what the channel is. Throws a domain error a person can act on. */
  verify(token: string, channel: string): Promise<ChannelInfo>;
  /** The requests this snapshot takes, or why it cannot go out. */
  plan(snapshot: Pick<ContentSnapshot, 'type' | 'parts'>, files: ReadonlyArray<PublishFile | null>): { steps: PublishStep[] } | { problem: PublishProblem };
  send(token: string, chatId: string, step: PublishStep, bodies: Uint8Array[]): Promise<SendResult>;
}

export function problemText(p: PublishProblem): string {
  switch (p.code) {
    case 'type': return `ordi does not send a ${p.type.replace('_', ' ')} itself: publish it by hand`;
    case 'part_too_long': return `Part ${p.part} has ${p.length} characters; the network takes ${p.limit}`;
    case 'too_many_media': return `${p.count} files are attached; the network takes ${p.limit} in one post`;
    case 'mixed_media': return 'Photos and videos cannot share a post with other files';
    case 'file_missing': return 'An attached file is no longer in the library';
    case 'file_too_big': return `${p.filename} is over ${p.limitMb} MB`;
    case 'media_too_big': return `The attached files are over ${p.limitMb} MB together`;
    case 'empty': return 'There is no text and no media to send';
  }
}
