/**
 * AI in the content editor (plan 2026-12-24-004, U2): a draft from an idea or
 * a few words, a shorter text, one in the brand's tone, one fit for the
 * network. The brand card, the network and the text become the rules and the
 * task (packages/shared content-writing.ts).
 *
 * A person's request runs as a text turn of the ordi assistant: the
 * workspace's Claude credential, `assistant.use`, the monthly limits, one
 * switch. The turn has no tools and writes nothing: the answer is a
 * suggestion the person accepts into their draft or drops.
 *
 * An agent is a writer itself, so it is handed the same rules and task
 * instead (writingBrief, get_writing_brief) and spends no turn.
 */
import {
  buildContentWritingRules, buildContentWritingTask, parseContentSuggestion, type ContentWritingInput,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { startTextTurn, stopTextTurn, textTurn, type TextTurnView } from '../assistant/service';
import { assertBrand, assertIdea, assertItemWriter } from './access';
import { loadAccount } from './items';
import { brandForWriting } from './service';

export interface WritingBrief { rules: string; task: string; brand: string; network: { name: string; charLimit: number | null } }

/** The rules and the task for one request, for someone who may write for the account's brand. */
export async function writingBrief(actor: Actor, input: ContentWritingInput): Promise<WritingBrief> {
  const account = await loadAccount(input.accountId);
  // The brand's own rule first: an account of a brand they cannot see is not there.
  const brand = await assertBrand(actor, account.brandId, 'member');
  assertItemWriter(actor);
  const { card, network } = await brandForWriting(brand, account.networkId);
  let idea: { topic: string; description: string | null; sourceUrl: string | null } | null = null;
  if (input.action === 'draft' && input.ideaId) {
    const found = await assertIdea(actor, input.ideaId);
    if (found.brand.id !== brand.id) throw err.validation('The idea belongs to another brand');
    idea = { topic: found.idea.topic, description: found.idea.description, sourceUrl: found.idea.sourceUrl };
  }
  return {
    rules: buildContentWritingRules({ brand: card, network }),
    task: buildContentWritingTask({ action: input.action, brand: card, network, parts: input.parts, about: input.about ?? null, idea }),
    brand: brand.name, network: { name: network.name, charLimit: network.charLimit },
  };
}

export interface SuggestionView {
  id: string;
  status: TextTurnView['status'];
  /** The suggested text once ready. */
  parts: { body: string }[];
  error: string | null;
}

function view(t: TextTurnView): SuggestionView {
  const parts = t.status === 'ready' ? parseContentSuggestion(t.text) : [];
  if (t.status === 'ready' && !parts.length) return { id: t.id, status: 'failed', parts: [], error: 'The answer was empty' };
  return { id: t.id, status: t.status, parts, error: t.error };
}

export async function suggest(actor: Actor, input: ContentWritingInput): Promise<SuggestionView> {
  if (actor.actorType !== 'user') throw err.forbidden('An agent writes the text itself: read the rules and the task with get_writing_brief.', 'assistant.use');
  const brief = await writingBrief(actor, input);
  return view(await startTextTurn(actor, { prompt: brief.task, systemAppend: brief.rules, title: `${input.action}: ${brief.brand}, ${brief.network.name}` }));
}

export const suggestion = async (actor: Actor, id: string): Promise<SuggestionView> => view(await textTurn(actor, id));
export const stopSuggestion = async (actor: Actor, id: string): Promise<SuggestionView> => view(await stopTextTurn(actor, id));
