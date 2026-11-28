# Recorded runtime transcripts

Real output from the agent runtimes, replayed by `agents-runtime-replay.test.ts`.
The adapters are tested against what the runtimes actually emit, never against
hand-written frames. Hand-written frames guess at the wire format, and the
Codex adapter once parsed a format `codex exec --json` never had.

Each file name carries the runtime and the version it was recorded with:

| File | Recorded with | What it is |
|---|---|---|
| `claude-0.3.261-fresh.jsonl` | `@anthropic-ai/claude-agent-sdk` 0.3.261 (Claude Code 2.1.261) | A run that reads a file with Bash, writes one and ends with the structured report |
| `claude-0.3.261-resume.jsonl` | same | The same session resumed with a follow-up instruction |
| `claude-0.3.261-lost.jsonl` | same | Resuming a session that does not exist: the error result, then the line `{"thrown": …}` for the error the SDK raised after it |
| `codex-0.172.0-*.jsonl` | `codex-cli` 0.172.0 | `codex exec --json` stdout for a fresh run, a resume and a lost session |
| `codex-0.172.0-*.stderr.txt` | same | Its stderr for the same calls |

## Recording again

When a runtime changes its output, record new files next to the old ones under
the new version, and point the tests at them. Keep the old files while a
deployed image may still run that version.

1. Use an empty git repository with a `README.md` containing `hello` as the
   working directory. Use a separate, empty runtime home: for Codex a
   `CODEX_HOME` holding only `auth.json` and
   `cli_auth_credentials_store = "file"`; for Claude, `settingSources: []`.
   Never record with a personal configuration.
2. **Claude:** call `query()` with `permissionMode: 'dontAsk'`, `Bash`, `Read`,
   `Write` and `Edit` allowed, the json_schema `outputFormat`, and the prompt
   "Run 'cat README.md' with Bash, then create NOTE.txt containing 'ok'". Then
   resume the session with a follow-up, and resume
   `00000000-0000-0000-0000-000000000000`.
3. **Codex:** run `codex exec`, then `exec resume`, with the arguments from
   `codexExecArgs()` and `--output-schema`, using the same prompts.
4. Before committing, read every file.
   - Replace local paths with `/home/user/...`.
   - Empty the init message's `slash_commands`, `agents`, `skills` and
     `plugins`, and keep only the run's own tools in `tools`. Those lists
     describe the recording machine.
   - Remove anything that names a person or an account.
