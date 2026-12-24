/** The skill a person's message runs, kept in its `meta`. */
import type { AssistantTurnSkill } from '@ordi/shared';

/** As it stood when the message was sent: an edit or a deletion since is the next run's. */
export interface MessageSkill extends AssistantTurnSkill { id: string }
export const skillOf = (m: { meta: unknown }): MessageSkill | null => (m.meta as { skill?: MessageSkill } | null)?.skill ?? null;

/** What a message says in one line: the skill it runs by its name, and the person's own words. */
export function saidIn(m: { text: string; meta: unknown }): string {
  const skill = skillOf(m);
  return skill ? [skill.name, m.text].filter(Boolean).join(': ') : m.text;
}
