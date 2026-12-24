/**
 * "/" in the composer (plan 2026-12-24-003, R23): which skills a line that
 * starts with it means. Pure, so the rules are unit-tested.
 */
export interface SlashSkill { id: string; name: string; description: string }

const fold = (s: string) => s.toLocaleLowerCase().replace(/\s+/g, ' ').trim();

/** What is typed after a leading "/", on its first and only line; null when the text is not one. */
export function slashQuery(text: string): string | null {
  return text.startsWith('/') && !text.includes('\n') ? text.slice(1) : null;
}

/** The skills every typed word is found in, by name or description: the exact name first, then names that start with it. */
export function matchSkills<T extends SlashSkill>(skills: readonly T[], query: string): T[] {
  const q = fold(query);
  if (!q) return [...skills];
  const words = q.split(' ');
  const rank = ({ name }: SlashSkill) => (fold(name) === q ? 0 : fold(name).startsWith(q) ? 1 : words.every((w) => fold(name).includes(w)) ? 2 : 3);
  return skills
    .filter((s) => { const all = fold(`${s.name} ${s.description}`); return words.every((w) => all.includes(w)); })
    .map((s, i) => ({ s, i, r: rank(s) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.s);
}

/**
 * "/weekly review for Acme" typed out instead of picked: the skill with the
 * longest name it starts with, and the rest as this run's details. After the
 * name comes a space or nothing, so "/projects/ORD" is a path and not the
 * skill "projects". Several when they share the name: which one is meant is
 * for the person to say. Null when it names none.
 */
export function typedSkills<T extends SlashSkill>(skills: readonly T[], text: string): { skills: T[]; details: string } | null {
  if (!text.startsWith('/')) return null;
  const said = text.slice(1).trimStart();
  let longest = 0;
  let found: T[] = [];
  for (const skill of skills) {
    const { length } = skill.name;
    if (said.slice(0, length).toLocaleLowerCase() !== skill.name.toLocaleLowerCase() || !/^(\s|$)/.test(said.slice(length))) continue;
    if (length > longest) { longest = length; found = [skill]; } else if (length === longest) found.push(skill);
  }
  return found.length ? { skills: found, details: said.slice(longest).trim() } : null;
}
