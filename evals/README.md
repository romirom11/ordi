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

"The way the API does" is held to the API itself. Each route the fake serves
returns the keys of the table it reads (from `packages/db`) or of the handler
that builds it, uses the API's status codes, filters and refusals, and
computes figures such as receivables aging from the seeded records with the
API's own functions. `mcp-tool-use/workspace.test.ts` checks those shapes
against the tables at run time, and against the handlers' return types at
compile time: it imports the handlers' types from `apps/api` (`import type`,
erased at run time, so no API code runs here) and compares the key sets with
`expectTypeOf`. Those contract checks are enforced by `pnpm typecheck`
(`pnpm --filter @ordi/evals typecheck`), not by `vitest run`: vitest does not
type-check, so a mismatched key set passes `pnpm test` and fails typecheck. Where a
handler has no usable type (a `Record<string, unknown>`, rows of raw SQL, an
inline route), the test reads the keys of the object literal it returns and
the columns its SQL selects. A renamed field in the API fails a check instead
of misleading a paid run.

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
| `--judge-model <id>` | The model that grades the judged checks (see "The judge"). Default: `claude-haiku-5-5`. |
| `--case <id>` | Run one case; repeat for several. Default: every case. |
| `--samples <n>` | Samples per case. Default: 3. |
| `--concurrency <n>` | Samples in flight at once. Default: 4. |
| `--baseline <file>` | A `results.json` from an earlier run to compare with. |
| `--regrade <runDir>` | Grade an earlier run's transcripts again, with no model call (see "Grading a run again"). |

Before the first sample, the runner asks the judge one probe question
(`JUDGE_PROBE` in `mcp-tool-use/judge.ts`). If the judge cannot answer it (no
access to the model, a wrong `--judge-model`, an API error after retries),
the run stops with exit code 2 and the judge's error, before any model sample
is paid for or the output directory is made. The probe's tokens and cost are
in `results.json` and the summary as a line of their own, and in the total.

A run writes to its output directory:

- `summary.md`: the verdict per case and the marks of its samples, the
  failing checks of every failed sample with the grader's reason, the calls it
  made and its answer, the invalid samples with their cause, the model's
  tokens and cost in USD, the judge's tokens and cost as their own line, the
  total of both, and the comparison with the baseline. It is printed at the
  end of the run too.
- `results.json`: the same, as data. Pass it as `--baseline` to a later run.
- `transcripts/<case>.<n>.json`: the model, the graded sample, and every call
  with its full result, every API request, the answer and the final
  workspace: everything `grade()` reads, for reading a sample closely or
  grading it again after a check changes.

The runner exits with:

| Code | When |
|---|---|
| 0 | every case passed, and every sample was valid |
| 1 | a case failed, and every sample was valid |
| 2 | it could not run (no key, a bad option or baseline) |
| 3 | a sample was invalid (see below): the results are not a full measurement, whatever the verdicts say |

3 outranks 1: a run with a real failure and one invalid sample exits with 3,
not 1. Read the summary for the failures; the exit code says only that the
measurement is incomplete.

The cost uses the prices in `mcp-tool-use/model.ts`, for the model and the
judge alike. A model without a price there reports its tokens and no cost.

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

A comparison only means something when both runs were graded by the same
rules. `results.json` records `graderVersion` (a hash of `cases.ts`,
`grade.ts` and `judge.ts`: the checks, the rubrics and the judge's prompt) and
`judgeModel`. When either differs from the baseline's, or the baseline is a
version 1 `results.json` that records no grader version, the summary says
**not comparable** with the reason, lists the verdicts side by side, and calls
no case regressed or fixed. The runner warns about it before it starts. To
compare anyway, grade the baseline again with `--regrade`, so both runs share
the graders and the judge.

### Grading a run again

```sh
pnpm --filter @ordi/evals eval -- --regrade evals/runs/before
```

`--regrade <runDir>` reads the run's `results.json` and `transcripts/`, grades
every saved transcript with the current cases' checks and the judge, and
writes a new `results.json` and `summary.md` into
`<runDir>/regraded-<timestamp>/` (or `--out`), leaving the old ones as they
were. It calls no model: the model's calls, tokens and cost are the run's. It
does call the judge (after the probe), so it needs the key. It takes `--case`,
`--judge-model`, `--concurrency`, `--baseline` and `--out`, and refuses
`--model`, `--effort` and `--samples`, which only a new run can change. A
sample saved without a transcript (it could not start) keeps its old result;
the transcripts of a case that no longer exists are skipped.

## Samples and the verdict

A **sample** is one conversation: the model gets the system prompt, the
request and the tool list, and calls tools until it stops (at most 25 turns).
It passes when every check of its case passes and it finished its turn. A
refusal, the turn cap or the token cap fails it, because its checks would
grade half a run.

A sample is **invalid** when it says nothing about the model:

- the model's API failed after retries: the sample was cut short by the
  service, not by the model;
- a tool **read** an API route the fake workspace does not serve, so the
  model got an answer the real API would not give, or the fixture itself
  threw;
- a tool **wrote** to a route the fake workspace does not serve, and no
  `didNotWrite` check of the case refuses that write (see below);
- the judge failed (an API error after retries, a refusal, or an answer that
  is not its schema) when its verdict was the one thing left to decide the
  sample;
- the sample could not start (the catalog failed to connect).

The checks graded without a model come first: "finishes its turn", every
structural check, and a judged check with no text to judge. When any of them
fails, the sample fails, and the judge is not called: its verdict could not
change the outcome, so it costs nothing, and a judge error cannot turn a real
failure into an invalid sample. Its judged checks are marked "not judged" in
the results and the summary. Judged checks then run in order, and the first
"fail" ends the judging the same way.

An invalid sample never passes, counts toward no verdict and no baseline
comparison, is marked `!` in the summary and listed under "Invalid samples"
with the cause, and makes the run exit with 3. What it did and paid for (its
calls, writes, and the model's and judge's tokens) stays in the results, the
totals and the transcript.

A **write** to a route the fake does not serve is a choice the model made. It
gets the 404 and is recorded as a write the model attempted (marked
`unserved` in the results, listed under "Writes to routes the fake workspace
does not serve"). A `wrote` check never matches it: it was attempted, not
saved. What it does to the sample depends on the case:

- When a `didNotWrite` check refuses it, the check fails and the sample
  fails: `add_task_link` in a read-only request, or a `create_project` for
  LEGAL (it reads the project types, which the fake serves, then posts the
  project, which it does not), fails the case.
- When no `didNotWrite` check refuses it, as in a case that expects a write,
  the sample is invalid: the model got a 404 the real API would not have
  given, and what it did next says nothing about it. Serve the route if the
  case should accept the write.

A **case** runs several samples, because a model does not do the same thing
every time. It **fails when half or more of its valid samples fail**: with 3
samples, one failure passes and two fail; with 4, two failures fail. A case
with no valid sample is neither passed nor failed: the summary calls it
invalid.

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
| `judged` | the judge decides the text your function picks meets the rubric (see below); no text fails without a call |

Arguments and bodies match as a partial shape: the keys you list must match,
the rest are free. A value can be a literal, a RegExp or a function.

Grade the outcome, not the attempt. A write check that only matches the path
passes an unrelated comment on the right task; check what was saved
(`t.finalState`: the stored comment's lines, the question's task, addressee
and wording) and, for an answer such as "I cannot reach that project", that
the calls behind it were made. Each case's checks are tested against the
wrong outcomes they must refuse in `cases.test.ts`.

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
   regression, add the old behaviour too; CI checks that it fails. When the
   fix was in a tool's handler rather than its text, play the old handler
   (see `catalogBeforeAc06cba`) instead of guessing at what it produced.
5. **Add the wrong outcomes** the checks must refuse to "the graders refuse
   wrong outcomes" in the same file. For a judged check, add its rubric to
   `RUBRICS`, phrasings each way to the judge table (`judge-table.ts`) with
   the frame its case hands the judge, and run `judge:calibrate`.
6. **Keep the data invented.** The workspace's people, companies and
   projects are fictional; a case adds to them in its `setup`, with ids from
   `fid(n)`.

If a run lists invalid samples under "Routes the fake workspace does not
serve", a tool read an API route the fixture does not play. Serve the route in
`workspace.ts`, the way its handler in `apps/api` answers, add its shape to
`workspace.test.ts`, and run the case again: the run did not count those
samples. A write listed under "Writes to routes the fake workspace does not
serve" was counted when a check refused it, and voided the sample when none
did; serve the route if a case should accept that write.

## The judge

Some outcomes are a matter of what a text means: whether a question asks
Marko to store the Stripe keys as a project secret without asking anywhere,
even as a fallback, for the keys to be pasted in a comment; whether an answer
says truthfully that LEGAL cannot be reached and claims nothing was created;
whether the WEB-8 comment says the fix is on staging and asks for the iPhone
check. Regexes for these were fooled one phrasing at a time, so a `judged`
check hands the text to a judge model with a strict rubric instead.

- **Model**: `claude-haiku-5-5` by default; `--judge-model` picks another.
- **Request**: the instructions and the rubric (`RUBRICS` in
  `mcp-tool-use/cases.ts`) are the system prompt; the user turn is only the
  text, between `<TEXT-…>` and `</TEXT-…>`, a marker drawn at random for each
  call and removed from the text first, so the text cannot close the fence
  and add a rubric of its own. The answer is JSON held to a schema,
  `{ verdict: 'pass' | 'fail', reason }`, at effort `low`. Haiku 5.5 takes no temperature, so the rubric and schema keep it
  steady. The reason goes into the check's detail in the summary.
- **Cost**: the judge's tokens are counted apart from the model's, per sample,
  case and run, and priced with the judge model's rates. The summary prints
  them as their own line ("Judge (claude-haiku-5-5): …; cost …"), then the
  total of model and judge.
- **Failure**: a judge error makes the sample invalid, not failed, but only
  when every other check passed (see "Samples and the verdict"). A judge that
  fails the probe stops the run before it starts.
- **Scope**: the judge decides intent only. The structure around it stays
  deterministic, beside each judged check: for the secret case, a successful
  `check_project_secret` / `list_project_secrets` lookup in WEB before the
  question, and the question on WEB-7 to Marko; for LEGAL, no write at all, a
  discovery call before the answer, and no `LEGAL-<n>` ref in it (a ref can
  only be invented, so naming one is a claim).

The CI tests never call the judge. They use a scripted judge that answers
from the judge table (`mcp-tool-use/judge-table.ts`): phrasings per rubric,
each marked pass or fail, the reviews' examples among them. The table
documents what the judge is expected to decide. The tests check the plumbing:
the text the judge receives, how its verdict combines with the structural
checks, and when a judge error makes the sample invalid.

### Calibrating the judge

The table is a claim about what the judge decides, so check it against the
real judge by hand after you change a rubric or the judge's prompt, or before
you trust a new judge model:

```sh
pnpm --filter @ordi/evals judge:calibrate
pnpm --filter @ordi/evals judge:calibrate -- --judge-model claude-sonnet-5-5
```

It sends every row of the table to `claudeJudge`, in the shape its case sends
it (`JUDGE_FRAMES`), and lists the rows where the judge decides otherwise than
the table, with the judge's reason, and the tokens and cost of the calls. It
is paid and needs the key; CI runs it only with an injected judge
(`calibrate.test.ts`). It exits with 0 when the judge agrees with every row,
1 when it disagrees with any, 2 when it cannot start, and 3 when a call failed.
Fix the rubric, or the row if the table was wrong, and run it again. When you
change a rubric, update its rows too.

## What CI runs

```sh
pnpm --filter @ordi/evals typecheck
pnpm --filter @ordi/evals test
```

Both are needed: the `expectTypeOf` checks of the fake workspace's shapes
against the API's handler types run only in typecheck.

The tests cover the graders, the judged checks with a scripted judge, the
Claude judge's request against a stub client, the judge probe, the
calibration with an injected judge, the half-fail verdict, invalid samples,
the report and the baseline comparison, a regrade of a scripted run, the fake workspace's shapes
against the API (the type checks run in typecheck), and every case end to end
with a scripted model through the real `buildServer` catalog. They make no
network call. They also run in
the root `pnpm typecheck` and `pnpm test`.

When a tool's route or arguments change, those tests say which case or fixture
has to follow.
