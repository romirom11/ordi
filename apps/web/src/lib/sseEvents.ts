/**
 * The live-stream events the app acts on (lib/sse.ts). Anything else on the
 * stream is ignored, so an event type the UI should follow has to be named
 * here.
 */
export const HANDLED_EVENTS: ReadonlySet<string> = new Set([
  'notification.created',
  'deal.stage_changed', 'deal.won', 'deal.lost', 'project.created', 'project.completed', 'project.pins_changed',
  'task.created', 'task.updated', 'task.status_changed', 'task.assigned',
  'task.input_requested', 'task.input_answered', 'task.input_withdrawn',
  'comment.created', 'comment.mentioned',
  'cycle.completed', 'page.published', 'page.updated', 'page.mentioned', 'time.entry_created',
  'quote.accepted', 'quote.declined', 'invoice.created', 'invoice.sent', 'invoice.updated', 'invoice.viewed',
  'invoice.overdue', 'invoice.paid', 'payment.recorded',
  'git.branch_created', 'git.pr_opened', 'git.pr_merged', 'git.pr_closed',
  // Pull requests and their reviews: the task's block and the project's list.
  'pull_request.opened', 'pull_request.updated', 'pull_request.merged', 'pull_request.closed', 'pull_request.ci_failed',
  'pull_request.ready_for_review', 'pull_request.reviewed', 'pull_request.build_read',
  'employee.onboarded', 'employee.exited', 'leave.requested', 'leave.decided',
  'applicant.hired', 'role.updated',
  'agent.run_queued', 'agent.run_started', 'agent.run_finished', 'agent.needs_input',
  'agent.run_event', 'agent.proposal', 'assistant.conversation', 'suggestion.updated',
  // What the client asked for, against the project's scope. The team's stream only.
  'client_request.received', 'client_request.updated',
  // Publications (content plan): the plan, the open card and the Inbox review queue.
  'content.submitted', 'content.approved', 'content.returned', 'content.published', 'content.publish_failed', 'content.mentioned',
]);
