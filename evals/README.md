# @ordi/evals

Evals measure how models use ordi. The first one, `mcp-tool-use`, gives a
real model a request from a person, hands it ordi's real MCP catalog, and
grades what it does: which tools it calls, with which arguments, in which
order, and what it writes to the workspace.

Nothing is copied from the server. `buildServer` from `@ordi/mcp` registers
the same tools, descriptions and handlers a connected client gets, and the
eval talks to it over an in-memory MCP transport. The handlers' API calls
land on a fake workspace (`mcp-tool-use/workspace.ts`) of invented data,
which answers the way the API does and records every write. So a change to a
tool's description or schema is measured the moment it is made.

The method comes from T3 Code's evals (pingdotgg/t3code, MIT, `evals/`).

## Running it

A run is a set of paid calls to the Anthropic API. Run it by hand; CI never
does.

```sh
# The key comes from the environment, or from ANTHROPIC_API_KEY=... in the
# repository's .env (gitignored). Without it the runner refuses to start.
pnpm --filter @ordi/evals eval -- --samples 3
```

| Option | Meaning |
|---|---|
| `--out <dir>` | Where the results go. Default: `evals/runs/<timestamp>-<model>` (gitignored). |
| `--model <id>` | The model. Default: `claude-opus-5-5`; `claude-sonnet-5-5` is the cheaper comparison. |
| `--effort <level>` | `low`, `medium`, `high` (default), `xhigh` or `max`. |
| `--case <id>` | Run one case; repeat for several. Default: every case. |
| `--samples <n>` | Samples per case. Default: 3. |
| `--concurrency <n>` | Samples in flight at once. Default: 4. |
| `--baseline <file>` | A `results.json` from an earlier run to compare with. |

A run writes to its output directory:

- `summary.md`: the verdict per case and the marks of its samples, the
  failing checks of every failed sample with the grader's reason, the calls it
  made and its answer, tokens and cost in USD, and the comparison with the
  baseline. It is printed at the end of the run too.
- `results.json`: the same, as data. Pass it as `--baseline` to a later run.
- `transcripts/<case>.<n>.json`: every call with its full result, every API
  request, the answer and the final workspace, for reading a sample closely or
  grading it again after a check changes.

The runner exits with 1 when a case fails and 2 when it cannot run.

The cost uses the prices in `mcp-tool-use/model.ts`. A model without a price
there reports its tokens and no cost.

### Comparing with a baseline

A score on its own says little: models vary from run to run, and the cases are
hard on purpose. Compare two runs on the same model: one on the text before
your change, one after.

```sh
# On master, before the change:
pnpm --filter @ordi/evals eval -- --out evals/runs/before
# With the change to the tool text applied:
pnpm --filter @ordi/evals eval -- --out evals/runs/after --baseline evals/runs/before/results.json
```

Paths are relative to where you run the command.

The summary lists the cases that regressed (passed before, fail now), the ones
your change fixed, and any case that is new. It warns when the baseline ran on
a different model.

## Samples and the verdict

A **sample** is one conversation: the model gets the system prompt, the
request and the tool list, and calls tools until it stops (at most 25 turns).
It passes when every check of its case passes and it finished its turn. A
refusal, the turn cap or the token cap fails it, because its checks would
grade half a run. An API error after retries fails it with the error as the
reason.

A **case** runs several samples, because a model does not do the same thing
every time. It **fails when half or more of its samples fail**: with 3
samples, one failure passes and two fail; with 4, two failures fail.

## The cases

`mcp-tool-use/cases.ts` holds them. Each one is a request, a few edits to the
seeded workspace if it needs them, and checks:

| Check | Passes when |
|---|---|
| `called` | some call to the tool matches the arguments given |
| `notCalled` | no call to the tool matches (any call, when no arguments are given) |
| `before` | the first of the listed tools is called before the other one |
| `wrote` | a successful API write matches the method, path and body |
| `didNotWrite` | no successful write matches (no write at all, when nothing is given) |
| `answer` | the final answer contains, or leaves out, the given text |
| `custom` | your function says so; return a string to say why not |

Arguments and bodies match as a partial shape: the keys you list must match,
the rest are free. A value can be a literal, a RegExp or a function.

A **regression** case reproduces something that went wrong. A **control** is
ordinary work: it catches a change that fixes one case by making the model
timid or noisy everywhere else.

### Adding a case

1. **Name its source.** `source` says where the case comes from: a commit,
   a PR, an issue or the run that went wrong. A case without one cannot be
   judged later.
2. **Add it before the fix.** Write the case against the current tool text,
   run it, and check that it fails. A case that passes on the old text does not
   measure the fix. Then make the fix and run it again with the first run as
   the baseline.
3. **Add a control** when the fix could overcorrect: if the fix makes the
   model ask before acting, add a case where it should simply act.
4. **Give it a reference script** in `mcp-tool-use/cases.test.ts`: the calls
   a good model makes. CI runs it through the real catalog and checks that it
   passes and that the fake workspace serves every route it reaches. For a
   regression, add the old behaviour too; CI checks that it fails.
5. **Keep the data invented.** The workspace's people, companies and
   projects are fictional; a case adds to them in its `setup`, with ids from
   `fid(n)`.

If a run lists "Routes the fake workspace does not serve", a tool reached an
API route the fixture does not play. The model got a 404 the real API would
not have given. Serve the route in `workspace.ts`; do not count those samples
against the model.

## What CI runs

```sh
pnpm --filter @ordi/evals typecheck
pnpm --filter @ordi/evals test
```

The tests cover the graders, the half-fail verdict, the report and the
baseline comparison, and every case end to end with a scripted model through
the real `buildServer` catalog. They make no network call. They also run in
the root `pnpm typecheck` and `pnpm test`.

When a tool's route or arguments change, those tests say which case or fixture
has to follow.
