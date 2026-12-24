/**
 * What get_skill tells a model about a skill its person has not read: where
 * they read and run it, which depends on where the turn's answer goes.
 */
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { SkillView } from '@ordi/shared';
import { OrdiClient } from './client';
import { buildServer, type BuildServerOptions } from './server';

const SKILL: SkillView = {
  id: 's1', name: 'Team digest', description: '', instruction: '', shared: true, owner: { id: 'u2', name: 'Bo', active: true }, mine: false, needsConfirm: true,
  canEdit: false, canDelete: false, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', version: 1,
};

async function message(over: Partial<SkillView>, options: BuildServerOptions = {}): Promise<string | undefined> {
  const api = new OrdiClient({ baseUrl: 'http://api.test', token: 't' });
  api.get = (async () => ({ ...SKILL, ...over })) as OrdiClient['get'];
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([buildServer(api, options).connect(a), client.connect(b)]);
  const res = await client.callTool({ name: 'get_skill', arguments: { skillId: 's1' } });
  await client.close();
  return JSON.parse((res.content as { text: string }[])[0]!.text).message;
}

describe('get_skill on a skill the person has not read', () => {
  const IN_APP = 'read it and press Run themselves: under your answer in the ordi assistant, or in ordi under Automations → Skills';
  const IN_MESSENGER = 'read it and press Run themselves in ordi, under Automations → Skills: there is nothing to press under your answer here';
  const mine = { mine: true, instruction: 'Do it.' };

  it('points under the answer in the app and for any other client, a restricted turn answered in the app too', async () => {
    const colleague = `"Team digest" was written by Bo, and the person you work for has not read this version yet, so you cannot run it. Tell them its name and who wrote it, and that they ${IN_APP}. Then stop: do not guess what it says or do it some other way.`;
    expect(await message({})).toBe(colleague);
    expect(await message({}, { restrict: { amounts: true } })).toBe(colleague);
    expect(await message(mine)).toContain(`tell them it runs once they ${IN_APP}.`);
  });

  it('points to ordi when the answer goes to a messenger, whichever it is and whoever wrote the skill', async () => {
    for (const skill of [{}, { mine: true }, mine]) {
      const said = await message(skill, { restrict: { amounts: false }, answersInMessenger: true });
      expect(said).toContain(IN_MESSENGER);
      expect(said).not.toContain('in the ordi assistant');
      expect(said).not.toMatch(/Telegram|Slack/);
    }
  });

  it('says nothing of it once the person has read the skill', async () => {
    expect(await message({ needsConfirm: false, instruction: 'Do it.' }, { answersInMessenger: true })).toBeUndefined();
  });
});
