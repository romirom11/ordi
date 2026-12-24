import '../../api/src/server';
import { startRelay } from '../../api/src/workers/relay';
import { startAgentRunsWorker } from '../../api/src/workers/agent-runs';
import { localRunBackend } from '../../api/src/domains/agents/run-service';
import { setRuntimeAdapter } from '../../api/src/domains/agents/runtime';
import { fakeAssistantRuntime } from './fake-runtime';
import { startFakeSlack } from './fake-slack';
import { startFakeTelegram } from './fake-telegram';
import { startMessengerWorker } from '../../api/src/domains/messengers/worker';

// Realtime belongs to the E2E stack; scheduled business jobs stay disabled.
startRelay(400);
// Agent runs execute in-process on a scripted runtime: no model is called (assistant.spec.ts).
setRuntimeAdapter(fakeAssistantRuntime());
startAgentRunsWorker(localRunBackend);
// Publishing to a channel talks to a stand-in; without the setting it would be the real Telegram.
if (!process.env.TELEGRAM_API_URL?.startsWith('http://127.0.0.1:')) throw new Error('TELEGRAM_API_URL must point at the stand-in, http://127.0.0.1:<port>');
startFakeTelegram(process.env.TELEGRAM_API_URL);
// Slack too (messengers-slack.spec.ts).
if (!process.env.SLACK_API_URL?.startsWith('http://127.0.0.1:')) throw new Error('SLACK_API_URL must point at the stand-in, http://127.0.0.1:<port>/api');
void startFakeSlack(process.env.SLACK_API_URL);
// The assistant's bot asks the same stand-in for messages (messengers.spec.ts).
startMessengerWorker();
