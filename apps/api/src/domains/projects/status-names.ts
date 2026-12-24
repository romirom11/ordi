/**
 * What a project's status means where its name is all there is to go by.
 * Statuses have a category (backlog, todo, in_progress, done, canceled) and
 * none of them says "in review".
 */

/** "In Review", "Code review", "На рев'ю", "Перевірка". */
export const isReviewStatus = (name: string): boolean => /review|рев['’]?ю|перевір/i.test(name);
