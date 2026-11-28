/**
 * Image build check (docker/Dockerfile.api): does the Codex CLI the image just
 * installed accept the invocation agent runs use? The image always installs
 * the latest release, so a release that drops an option ordi passes shows up
 * here, in the build log, instead of as every Codex run failing at start.
 *
 * Exit 0 when it does, 1 when it does not or the CLI is missing. The
 * Dockerfile reports the failure without failing the build: Codex is an
 * optional runtime, and Settings → Agents shows the same reason.
 */
import { createCodexAdapter } from './domains/agents/runtime/codex';

const result = await createCodexAdapter().available();
if (result.ok) {
  console.log(`codex runtime: ${result.version} accepts the run invocation`);
} else {
  console.log(`warning: codex runs will not start: ${result.error}`);
  process.exitCode = 1;
}
