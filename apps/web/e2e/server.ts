import '../../api/src/server';
import { startRelay } from '../../api/src/workers/relay';
import { startAgentRunsWorker } from '../../api/src/workers/agent-runs';
import { localRunBackend } from '../../api/src/domains/agents/run-service';
import { setRuntimeAdapter } from '../../api/src/domains/agents/runtime';
import { fakeAssistantRuntime } from './fake-runtime';

// Realtime belongs to the E2E stack; scheduled business jobs stay disabled.
startRelay(400);
// Agent runs execute in-process on a scripted runtime: no model is called (assistant.spec.ts).
setRuntimeAdapter(fakeAssistantRuntime());
startAgentRunsWorker(localRunBackend);
