/**
 * Slack for the e2e stack (SLACK_API_URL): the stand-in of the API's own
 * tests, and beside it what the suite does as a person or an admin there.
 *
 * POST /e2e/begin {scope} – this ordi has a public https address, and the next
 * approval of the app gives these scopes; {scope: null} takes it all back.
 * POST /e2e/write {text} – a person writes to the app. GET /e2e/sent – what it said.
 */
import { env } from '../../api/src/env';
import { SlackStandIn, type SlackAccount } from '../../api/src/test/slack-stand-in';

const OLENA: SlackAccount = { id: 'U0OLENA', im: 'D0OLENA', name: 'olena' };

export async function startFakeSlack(url: string): Promise<void> {
  const slack = new SlackStandIn();
  const apiUrl = env.apiUrl;
  const deliver = async (path: string, payload: object) => {
    const raw = JSON.stringify(payload);
    const res = await fetch(`http://127.0.0.1:${env.port}/api/v1/integrations/slack/${path}`, { method: 'POST', headers: slack.headers(raw, 'application/json'), body: raw });
    if (!res.ok) throw new Error(`ordi answered ${res.status}`);
    return true;
  };
  slack.control = (path, body) => {
    if (path === '/e2e/sent') return Promise.resolve(slack.sent());
    if (path === '/e2e/write') return deliver('events', slack.message(OLENA, (JSON.parse(body) as { text: string }).text));
    if (path !== '/e2e/begin') return null;
    const { scope } = JSON.parse(body) as { scope: string[] | null };
    env.apiUrl = scope ? 'https://ordi.e2e.example' : apiUrl;
    if (scope) slack.grant.scope = scope; else slack.reset();
    return Promise.resolve(true);
  };
  await slack.start(Number(new URL(url).port));
}
