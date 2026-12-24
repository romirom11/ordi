/**
 * Suggestions (plan 2026-12-24-003, R18): what ordi noticed has not happened,
 * with a ready action. The same ones the person has in their Inbox, decided
 * the same way.
 *
 * accept_suggestion runs another tool, so under the confirm policy it waits
 * when that tool may wait (MCP_SELF_PROPOSING_TOOLS): it reads the
 * suggestion to know. What it runs or proposes is pinned by `rev` to what the
 * caller read, so a suggestion that has changed since is refused.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SUGGESTION_DAILY_LIMIT_MAX, SUGGESTION_SNOOZES, type MyMessengerView, type SuggestionList, type SuggestionView } from '@ordi/shared';
import { OrdiApiError, type OrdiClient } from './client';
import { wrap } from './format';
import { apiPath, raw } from './paths';
import { proposeCall, type ConfirmPolicy } from './proposals';

const idArg = z.string().describe('Suggestion id (list_suggestions)');
const actionArg = z.string().optional().describe('Action id, when the suggestion has more than one; the first that runs something otherwise');

const CHANGED = '[conflict] The suggestion has changed since it was read, and nothing was done. Read it again with get_suggestion, and tell the person what is different before accepting.';

/** What a model needs of a card: no layout, no empty fields. */
function suggestionOut(s: SuggestionView) {
  return {
    id: s.id, kind: s.kind, status: s.status, title: s.title, link: s.href,
    reasons: s.reasons.map((r) => r.text),
    actions: s.actions.map((a) => (a.href
      ? { id: a.id, label: a.label, opens: a.href }
      : {
        id: a.id, label: a.label, runs: a.tool, rev: a.rev,
        ...(a.fields.length ? { fields: a.fields.map((f) => ({ key: f.key, label: f.label, kind: f.kind, value: f.value, ...(f.fillIn ? { writeFirst: `[${f.fillIn}]` } : {}) })) } : {}),
        ...(a.editFirst ? { choose: 'Its values are the person\'s to choose: ask before accepting.' } : {}),
        ...(a.copyField ? { note: `${a.submitLabel ?? a.label}: ordi sends nothing itself. Accept only when the person has the text and sends it.` } : {}),
        ...(a.preview ? { preview: a.preview } : {}),
      })),
    ...(s.snoozedUntil ? { snoozedUntil: s.snoozedUntil } : {}),
    ...(s.error ? { lastError: s.error } : {}),
    ...(s.outcome ? { outcome: { state: s.outcome.state, text: s.outcome.text, link: s.outcome.href, ...(s.outcome.copy ? { textToSend: s.outcome.copy } : {}) } } : {}),
  };
}

const messengersOut = (all: MyMessengerView[]) => all.map((m) => ({ messenger: m.provider, linked: m.link !== null, suggestions: m.link?.suggestions ?? false }));

export function registerSuggestionTools(server: McpServer, client: OrdiClient, options: { confirm?: ConfirmPolicy } = {}): void {
  const read = (id: string) => client.get<SuggestionView>(apiPath`/suggestions/${id}`);
  const post = async (id: string, what: string, body: unknown = {}) =>
    suggestionOut(await client.post<SuggestionView>(apiPath`/suggestions/${id}/${raw(what)}`, body));

  server.tool('list_suggestions', 'What ordi noticed has not happened and suggests as the person\'s next step: a won deal without a project, and the like. Each has its reasons, and actions ready to run. '
    + 'today is what the person is shown today, more is what waits behind it. Answers "what did I miss" and "what should I do next". Reading decides nothing.', {},
  () => wrap(async () => {
    const list = await client.get<SuggestionList>('/suggestions');
    if (!list.enabled) return { today: [], more: [], note: 'Suggestions are switched off (get_suggestion_settings).' };
    return { today: list.today.map(suggestionOut), more: list.more.map(suggestionOut), moreTotal: list.moreTotal };
  }));

  server.tool('get_suggestion', 'One suggestion as it stands now: its reasons, what each action would do (fields and preview), and what came of it once accepted.', { suggestionId: idArg },
    ({ suggestionId }) => wrap(async () => suggestionOut(await read(suggestionId))));

  server.tool('edit_suggestion', 'Change the values a suggestion\'s action will use – a project\'s name, a draft\'s text – without running it. The person sees them on the card, and accepting uses them.', {
    suggestionId: idArg,
    edits: z.record(z.string(), z.string().nullable()).describe('Field key -> new value (keys from the action\'s fields); null goes back to ordi\'s own value'),
    action: actionArg,
  }, ({ suggestionId, edits, action }) => wrap(async () =>
    suggestionOut(await client.patch<SuggestionView>(apiPath`/suggestions/${suggestionId}`, { edits, ...(action ? { action } : {}) }))));

  server.tool('accept_suggestion', 'Run a suggestion\'s action, as the person: it creates, changes or sends what the suggestion shows, and closes it. Only when the person says so – asked what a suggestion is about, answer and leave it open. '
    + 'Do not do the same thing with another tool instead: the suggestion would stay open. One that failed stays open with lastError.', {
    suggestionId: idArg,
    action: z.string().min(1).describe('Action id, as list_suggestions or get_suggestion gave it'),
    rev: z.string().min(1).describe('That action\'s rev from the same read: refuses if what it would do has changed since'),
    edits: z.record(z.string(), z.string().nullable()).optional().describe('Values to change first, as in edit_suggestion'),
  }, (input) => wrap(async () => {
    const { suggestionId, ...body } = input;
    if (options.confirm) {
      const current = await read(suggestionId);
      const action = current.actions.find((a) => a.id === body.action);
      if (action && current.status === 'open' && action.rev !== body.rev) throw new Error(CHANGED);
      if (action?.needsApproval && current.status !== 'accepted') {
        return proposeCall(options.confirm, {
          tool: 'accept_suggestion', target: suggestionId,
          arguments: { suggestionId, ...body },
        });
      }
    }
    try {
      return await post(suggestionId, 'accept', body);
    } catch (e) {
      if (e instanceof OrdiApiError && e.code === 'version_conflict') {
        throw new Error(CHANGED);
      }
      throw e;
    }
  }));

  server.tool('snooze_suggestion', 'Put a suggestion off: it comes back on that day if it is still true.', {
    suggestionId: idArg, until: z.enum(SUGGESTION_SNOOZES).describe('next_week is the coming Monday'),
  }, ({ suggestionId, until }) => wrap(() => post(suggestionId, 'snooze', { until })));

  server.tool('dismiss_suggestion', 'Mark a suggestion as not needed. The same one does not come back unless something new happens. For the whole kind, update_suggestion_settings.', { suggestionId: idArg },
    ({ suggestionId }) => wrap(() => post(suggestionId, 'dismiss')));

  server.tool('reopen_suggestion', 'Take back a snooze or a dismissal. What an accepted suggestion did is not undone.', { suggestionId: idArg },
    ({ suggestionId }) => wrap(() => post(suggestionId, 'reopen')));

  server.tool('get_suggestion_settings', 'The person\'s suggestion settings (on or off, how many a day, the hours new ones appear in, which kinds, whether they also go to the person\'s chat in a messenger) and the workspace\'s, with every kind this person could get.', {},
    () => wrap(async () => {
      const [settings, kinds, messengers] = await Promise.all([
        client.get<Record<string, unknown>>('/suggestions/settings'), client.get<{ data: unknown[] }>('/suggestions/kinds'),
        // Without the assistant there are no messengers either.
        client.get<{ data: MyMessengerView[] }>('/messengers/mine').catch((e: unknown) => { if (e instanceof OrdiApiError && e.status === 403) return { data: [] }; throw e; }),
      ]);
      return { ...settings, kinds: kinds.data, messengers: messengersOut(messengers.data) };
    }));

  server.tool('update_suggestion_settings', 'Change suggestion settings: the person\'s own, or with scope workspace everybody\'s (needs settings.manage). Fields left out stay.', {
    scope: z.enum(['mine', 'workspace']).optional().describe('mine (default) or workspace'),
    enabled: z.boolean().optional().describe('Suggestions as a whole'),
    kinds: z.record(z.string(), z.boolean()).optional().describe('kind -> on or off (get_suggestion_settings lists them)'),
    dailyLimit: z.number().int().min(1).max(SUGGESTION_DAILY_LIMIT_MAX).optional().describe('How many a day; mine only'),
    fromHour: z.number().int().min(0).max(23).optional().describe('New ones appear from this hour, in the person\'s time zone; mine only'),
    toHour: z.number().int().min(1).max(24).optional().describe('…and until this one; mine only'),
    messengers: z.record(z.string(), z.boolean()).optional().describe('messenger ("telegram", "slack") -> whether suggestions also go to the person\'s chat there; they stay in ordi either way. They go to one messenger at a time: on in one is off in the other. Only a linked account (get_suggestion_settings); mine only'),
  }, ({ scope, messengers, ...patch }) => wrap(async () => {
    const own = Object.values(patch).some((v) => v !== undefined);
    const chats = Object.entries(messengers ?? {});
    if (!own && !chats.length) throw new Error('Nothing to change: pass enabled, kinds, dailyLimit, fromHour, toHour or messengers.');
    if (scope !== 'workspace') {
      // The messengers first: one that is not linked is refused before anything has changed.
      let after: MyMessengerView[] | null = null;
      for (const [messenger, suggestions] of chats) after = (await client.patch<{ data: MyMessengerView[] }>(apiPath`/messengers/${messenger}/link`, { suggestions })).data;
      return { ...(own ? { mine: await client.patch('/suggestions/settings', patch) } : {}), ...(after ? { messengers: messengersOut(after) } : {}) };
    }
    if (patch.dailyLimit !== undefined || patch.fromHour !== undefined || patch.toHour !== undefined || chats.length) {
      throw new Error('dailyLimit, fromHour, toHour and messengers are each person\'s own: call again without them, or with scope mine.');
    }
    return { workspace: await client.patch('/suggestions/settings/workspace', patch) };
  }));
}
