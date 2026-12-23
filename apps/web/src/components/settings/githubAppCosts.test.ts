import { describe, it, expect } from 'vitest';
import { githubAppCosts } from './githubAppCosts';

const lacks = (permissions: string[], events: string[] = []) => ({ permissions: permissions.map((name) => ({ name })), events });

describe('what a GitHub App without a permission or an event costs', () => {
  it('Actions alone costs the logs of failed jobs, not the automations on failed checks', () => {
    expect(githubAppCosts([lacks(['actions'])])).toEqual(['settings.ghCostActions']);
  });

  it('either Checks or its event costs the automations on failed checks', () => {
    expect(githubAppCosts([lacks(['checks'])])).toEqual(['settings.ghCostChecks']);
    expect(githubAppCosts([lacks([], ['check_suite'])])).toEqual(['settings.ghCostChecks']);
  });

  it('says each cost once, however many accounts lack it', () => {
    const old = lacks(['checks', 'actions'], ['check_suite']);
    expect(githubAppCosts([old, old, lacks(['contents', 'pull_requests'], ['push', 'pull_request'])])).toEqual([
      'settings.ghCostChecks', 'settings.ghCostActions', 'settings.ghCostContents', 'settings.ghCostPullRequests', 'settings.ghCostPush', 'settings.ghCostPullRequestEvent',
    ]);
    expect(githubAppCosts([])).toEqual([]);
  });
});
