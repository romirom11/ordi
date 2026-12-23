/**
 * What does not work while the GitHub App lacks a permission or an event
 * ordi uses: each missing piece has its own cost, said once however many
 * accounts lack it. The keys are the notice's strings (IntegrationsPanel).
 */
const COST: Record<string, string> = {
  // check_suite is delivered with Checks: read and the event itself; Actions plays no part in it.
  checks: 'settings.ghCostChecks',
  check_suite: 'settings.ghCostChecks',
  actions: 'settings.ghCostActions',
  contents: 'settings.ghCostContents',
  pull_requests: 'settings.ghCostPullRequests',
  push: 'settings.ghCostPush',
  pull_request: 'settings.ghCostPullRequestEvent',
};

export function githubAppCosts(missing: { permissions: { name: string }[]; events: string[] }[]): string[] {
  const pieces = missing.flatMap((m) => [...m.permissions.map((p) => p.name), ...m.events]);
  return [...new Set(pieces.map((p) => COST[p]).filter((k): k is string => !!k))];
}
