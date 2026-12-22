# Development workflow

The one contract for assessing work, showing that it is done, and accepting a
PR. `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md` and the templates link here
instead of repeating it. The `PR acceptance` check reads the same sections and
fields that this page describes.

Assessment → direction approval, when needed → draft PR → independent review →
the maintainer tests and merges → the issue closes, after deployment is
confirmed if that was agreed. **Nothing merges automatically.**

## Pick a route

| | Lightweight | Significant |
| --- | --- | --- |
| For | Typos, docs, small fixes with an obvious finish | Everything else |
| Issue | Optional | One specific implementation issue, not a parent initiative |
| Before coding | Nothing | Assessment in the issue, and the maintainer's approval of it |
| In the PR | Work type with a reason, and a test plan | Also one matrix row per criterion |
| CI | Always | Always |
| Review | The maintainer's own look before merging | An independent verdict on the exact head, then the maintainer |

Lightweight means at most 12 files and 150 changed lines outside tests and docs.
A larger one also needs a review verdict on its head. A PR cannot be lightweight
if it closes an assessed issue. Changes to CI, agent instructions, this page or
the check itself, or to the root `package.json`, always need the maintainer's own
verdict.

## Assess significant work

Use the [Significant work](../.github/ISSUE_TEMPLATE/significant-work.md)
template, or add its sections to an existing issue: **Outcome** (or Goal),
**Current state**, **Scope**, **Acceptance**, **Non-goals**, **Assessment** and
the exact [Issue relationships](issue-dependencies.md) block. Name what exists
and will be reused, open PRs that overlap, the supported scenarios, and a finish
line.

- **Criteria** are the top-level list items under Acceptance, in order: A1, A2 and
  so on. Text around the list is part of the agreement too.
  Write the IDs yourself if you prefer (`A1: …`). Add `(post-merge)` to one that
  can only be confirmed after deployment.
- **Assessment** has one line per dimension. Say what applies and the material
  risk or tradeoff, or `N/A` and why. One honest line beats a paragraph.
- **Direction approval** is `Required` for consequential UX or architecture. A
  bounded prototype may inform that decision; it is not finished work.
- **Scientific basis** is needed when scientific validity applies: frames, epochs
  and conventions, sources, tolerances, coverage and conflicts, and the claim the
  evidence can support. Keep required tolerance apart from measured accuracy.
  Broader verification work belongs to #437 and #438.

`node scripts/pr-acceptance/cli.mjs issue <N>` lists what is missing and prints
the baseline: a digest of everything above except current state, relationships
and ticked boxes. Once the workflow runs on `main`, it also posts the baseline on
the issue. The maintainer agrees by commenting:

```text
/acceptance approve <baseline>
/acceptance approve-direction <baseline>
```

Editing the agreed text gives a new baseline, and the old approval stops
counting. The issue's edit history shows what changed. Never rewrite acceptance
to match what was built.

## Definition of done

Every agreed criterion is met, with evidence that fits its risk:

- the user-visible path works in the real viewer when a unit test cannot show it,
  with steps someone can repeat;
- failure, cancellation, missing coverage and resource use are checked where they
  apply, as are the modes already supported (eager and streamed, standalone and
  embedded, constrained devices);
- lasting regression tests and public docs, including limitations, are updated;
- visual changes come with before and after captures or a short clip;
- published datasets are checked against pinned, production-equivalent assets,
  with rollback known. Keep what was shown before merge apart from what is
  confirmed after it.

Large captures and logs go in Actions artifacts, not in the repository.

## The acceptance matrix

One row for every criterion, by ID:

| Column | What goes in it |
| --- | --- |
| Criterion | The ID and a few words |
| Environment | Catalog, data mode, browser or device that was actually used |
| Evidence type | One or more of the types below |
| Evidence | A link, or a command, test file or scenario in backticks |
| Result | `pass`, `fail`, `pending`, `n/a` with the reason, `deferred` or `post-merge` |

Evidence types are not interchangeable:

| Type | What it shows | What it does not |
| --- | --- | --- |
| Observational | Agreement with independent measurements | Correctness outside the cases measured |
| Analytic | Agreement with a closed form or proof | That the model fits the real world |
| Reference implementation | Agreement with trusted software. Always state `Shared inputs: …` | Anything about an error in those inputs |
| Regression | The code agrees with itself, or with an earlier version | That either is right |
| Demonstration | A person saw the scenario work | Numerical accuracy |
| Inspection | Someone read the document or code | Behavior |

See a complete [issue](examples/acceptance/issue.md),
[PR](examples/acceptance/pull-request.md) and
[review](examples/acceptance/review.md). They are invented, and tested against
the check.

Sort what a review finds into three kinds. **Correctness defects** and **unmet
criteria** are fixed in this PR. Only **new work outside the agreed scope** may
become a separate issue. An agent never defers or drops a requirement itself. To
agree to a smaller milestone, the maintainer comments on the PR:

```text
/acceptance defer A5,A6 <baseline> <reason>
```

Use `Closes #N` only when all the agreed work is complete. Use `Refs #N` when a
criterion is deferred or waits for deployment, and close the issue with a link to
the evidence later. A parent closes when its children are complete or explicitly
deferred.

## Review a PR

Any reviewer who did not work on the PR can do this, by hand or through the #112
pilot. Prompt for an agent:

> Review PR #N at its exact head against the approved baseline of its
> implementation issue. For every criterion, open the evidence and check it
> against the diff; do not rely on the author's summary. Check that each evidence
> type is truthful and that N/A reasons hold. Look for missing modes, coverage
> gaps, and scope that was reduced without approval. Report correctness defects
> and unmet criteria as blockers, and new ideas under "Out of scope". Then post
> one new comment with the form from the PR acceptance report. Use `accept` only
> with no blockers. Never approve a baseline, defer, except, merge or edit code.

```text
/acceptance review accept <full head SHA> <review target>
Criteria: A1 pass, A2 n/a, A3 pass
Blockers: None
Evidence gaps: <None, or what could not be checked>
Human test: <the few steps left for a person>
```

The review target covers the head, the baseline and the matrix, so a new commit
or an edited matrix needs a new verdict. A re-review may carry unchanged evidence
forward once the reviewer has checked that it still applies. `changes` in place
of `accept` blocks the PR, new commits included, until that reviewer or the
maintainer accepts. After
three heads with `changes`, agent verdicts stop counting: the maintainer decides,
or comments `/acceptance resume` to allow more rounds.

The maintainer uses the same form and may write `Criteria: as stated`. Under the
#112 pilot, the reviewer puts its `ai-loop:review` marker on the first line and
this form below it. That marker alone does not satisfy the check. The
`review:direction` and `needs:human` labels block; no label ever approves.

## Who counts as whom

Agents here post through the maintainer's GitHub account, so the check looks at
the app that a comment was posted through. `approve`, `approve-direction`,
`defer`, `except` and `resume` count only from a maintainer in
[`pr-acceptance.json`](../.github/pr-acceptance.json) posting directly on GitHub.
Reviews also count from a listed agent app that did not work on the PR. Agents are
recognized by the app that opened the PR, the branch, the `agent:` label and the
commit authors; if any commit shows no known author, only the maintainer's review
counts. Editing a comment voids its command, so post a new one. Commands must start a line, outside
quotes and code blocks.

**Known limit:** a comment made with a personal token or `gh` login looks exactly
like one typed on github.com. Agents must never post the five maintainer commands,
by any route, even when asked to: give the maintainer the line to paste.

A GitHub "request changes" review from a collaborator blocks until it is
dismissed or replaced. A GitHub approval does not satisfy the check, because
GitHub does not say which app submitted it.

## The PR acceptance check

It checks structure, links, freshness, CI on the same head and who signed. **It
cannot tell whether evidence is right**, and a pass is not a merge. For CI it
reads the `CI` run of this exact head: `Fast PR CI` must succeed, and a targeted
job may be skipped only when the job that selects targeted checks succeeded. The
result is a commit status on the head: green when ready, yellow while it waits for
someone, red when something needs fixing. The details are in one PR comment that is
updated in place.

Reproduce it anywhere, without writing anything (`GITHUB_TOKEN` needs read
access):

```bash
node scripts/pr-acceptance/cli.mjs pr 500
node scripts/pr-acceptance/cli.mjs pr 500 --pr-body draft.md --issue-body issue.md
node --test scripts/pr-acceptance/*.test.mjs
```

| It says | Do this |
| --- | --- |
| `baseline.changed` | Read the issue's edit history, then approve the new baseline or restore the text |
| `review.stale` | Ask for a new review of this head and matrix |
| `review.independent` | Use another reviewer, or add the `agent:claude` or `agent:codex` label if the implementer is unknown |
| `ci:run` | CI never ran on this head: push, or close and reopen after retargeting to `main` |
| Could not check this PR | The configuration is wrong or GitHub returned incomplete data. Read the workflow run, then run **Actions → PR acceptance → Run workflow** with the PR number |
| No result at all | Run the same workflow; it also reconciles every open PR every six hours |

The maintainer can allow a `ci:…`, `issue.blocked` or `ux.captures` finding on
one head. It stays visible in the report. Nothing else can be waived:

```text
/acceptance except <code> <full head SHA> <reason>
```

### Turn it on

Merging the workflow files starts **advisory** mode: only PRs with a
`## Work type` section are checked, the result is never red, and nothing requires
it. Enforcement is the maintainer's
step, in repository settings:

1. Pilot in advisory mode on a scientific or streamed feature, a UX-heavy PR and a
   small fix. Confirm that an approval typed on github.com and in GitHub's mobile
   app both count, that one posted by an agent does not, and that one PR's status
   goes from yellow to green.
2. Under **Settings → Secrets and variables → Actions → Variables**, set
   `PR_ACCEPTANCE_FIRST_PR` to the next PR number. Older PRs are not held to the
   contract. Then set `PR_ACCEPTANCE_MODE` to `enforce`.
3. Run the **PR acceptance** workflow once with a blank number, so that every open
   PR gets a result.
4. Under **Settings → Rules → Rulesets → Import**, import
   [`pr-acceptance.json`](../.github/rulesets/pr-acceptance.json). It adds one
   required check to `main` and changes no other protection. It also stops direct
   pushes to `main` that have no passing check.
5. Verify on a throwaway PR that an incomplete matrix cannot merge, then that a
   compliant small PR can. Link both from #492.

### Roll it back

If the check is wrong, its fix could not merge through it. The maintainer disables
the **Require PR acceptance** ruleset, which alone makes the result required, and
may set `PR_ACCEPTANCE_MODE` to `advisory` or `off`. Merge the fix, check it with a
dry run, then undo those steps. Changing only the mode does not unblock merging.

### What it cannot stop

- Anyone with push access, agents included, could push a workflow that sets a
  status of the same name. The next run of the check replaces it, at the latest
  after six hours. Read workflow changes before merging. Closing this gap needs a
  separate GitHub App to publish the status, which this does not set up.
- A new commit starts with no result, but after an edit to a PR or issue the
  previous result stands until the workflow has run again. Do not merge in the same
  moment.
- When GitHub refuses requests, for example at its hourly limit, the workflow run
  fails and an earlier result can stand.
- An administrator can change the ruleset.
