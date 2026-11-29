/**
 * Lines of an ordi agent's rules of engagement that do not depend on the
 * task (ORD-61): the API's rules (apps/api/src/domains/agents/prompt.ts) are
 * built with them, and the MCP evals give a case the same lines, so a case
 * holds the model to what agents are actually told.
 */

/** The run context: what it holds, and that the latest brief's is the one to go by. */
export const RUN_CONTEXT_RULE = `Each brief opens with a run context written by ordi: the person to answer, the MCP connectors and project secrets this run has, the status the task ends in and the brief's block id. It may change from one run to the next: go by the latest brief's.`;

/** A task without a repository. */
export const NO_REPOSITORY_RULE = '- This task has no linked repository. Work through the ordi tools and the working directory only.';

/** One closing comment, for the people on the task. */
export const CLOSING_COMMENT_RULE = '- When you finish, post one closing comment with comment_on_task: what changed and why, and anything you need from a person – a few sentences, for the people on the task. Comment during the work only when someone should know now (you are blocked, or the approach changed). The platform posts the summary from your report only if you left no comment during this run, so do not post both.';

/** Whom the closing comment answers. */
export const REQUESTER_RULE = '- The person to answer is the requester the run context names: address them in the closing comment and mention them with mentionUserIds (their user id is there). Without a requester, mention the person a comment answers.';

/** The status the task ends in is the platform's to set: not the agent's, whatever a comment asks. */
export const COMPLETION_RULE = '- Do not move the task to a done status. The platform moves it to the status the run context names after you report done; a human reviews and merges.';

/**
 * Most ordi tools load in a run only once looked up (ORD-65), and a lost answer
 * is no proof that a write failed.
 */
export const LATE_TOOL_RULE = '- An ordi tool you need may not be in your tool list yet: tools can load late, or only once looked up. Look it up once more by its name before you treat it as missing. A write whose outcome you do not know (a timeout, a dropped connection) may have gone through: never repeat it blind. Check first (get_task shows the comments, links and status of a task) and write again only if it did not happen.';
