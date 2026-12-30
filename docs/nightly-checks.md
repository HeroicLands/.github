# Nightly checks

A nightly check is a slow check that runs once a night instead of on every pull
request. The shared workflow `.gitea/workflows/nightly-checks.yml` runs a
repository's nightly checks on the `nightly` runner label. It retries a failing
check once. It files one issue for each check that still fails. A report check
never fails the job; its findings go into one standing issue instead. A
repository adopts the workflow with a caller workflow of about 20 lines.

A check belongs here when one command takes more than 8 minutes. A step that
produces an artifact, such as a font build or a content pack, stays in the
pull-request job. The nightly job checks; it does not build what a release
ships.

## A caller with two checks

The caller lives in the repository as `.gitea/workflows/nightly.yml`. It names
the schedule, the setup command and the checks:

```yaml
name: Nightly checks

on:
    schedule:
        - cron: "15 8 * * *"
    workflow_dispatch:
    pull_request:
        branches: [main]
        types: [labeled, synchronize]

permissions:
    contents: read

jobs:
    nightly:
        if: >-
            github.event_name != 'pull_request' ||
            contains(github.event.pull_request.labels.*.name, 'ci/slow')
        uses: HeroicLands/.github/.gitea/workflows/nightly-checks.yml@<sha> # main
        with:
            setup: npm ci
            checks: |
                [{ "name": "Tests", "command": "npm test", "timeout-minutes": 60 },
                 { "name": "Types", "command": "npm run build:types" }]
        secrets:
            RELEASE_BOT_TOKEN: ${{ secrets.RELEASE_BOT_TOKEN }}
```

`<sha>` is a commit of this repository's `main`, written in full. The caller
pins it the way the end-to-end callers do, and moves it forward to take a newer
version. The workflow fetches its two actions from `main`.

## The three triggers

The `schedule` trigger runs the checks every night. Gitea reads a cron
expression in UTC. The nightly window is midnight to 04:00 Pacific time. That
window is 08:00 to 12:00 UTC in winter and 07:00 to 11:00 UTC in summer, because
Pacific time moves one hour forward in summer while UTC stays fixed. A start
between 08:00 and 10:00 UTC therefore falls inside the window in both seasons,
and a check of up to an hour still ends by 11:00 UTC.

Each repository starts at its own time. The spacing is the repository's expected
run time plus a 30-minute gap, so the queue on the nightly runner stays short:

| Repository    | Cron         | Start, UTC |
| ------------- | ------------ | ---------- |
| package-build | `0 8 * * *`  | 08:00      |
| fonts         | `55 8 * * *` | 08:55      |
| thalorna      | `50 9 * * *` | 09:50      |

The nightly runner runs one job at a time, so a job that starts while another
runs waits for it. The waits do not change the order.

The `workflow_dispatch` trigger runs the checks by hand from the Actions page. A
manual run on `main` reports like a scheduled one. A manual run on another
branch writes its job summary and files nothing.

The `pull_request` trigger runs the checks on a pull request that carries the
`ci/slow` label. The `if` line skips every other pull request. Adding the label
starts a run, and each push to a labelled pull request starts another. Adding
any other label to a labelled pull request also starts a run. A pull-request run
writes its job summary and files no issue, because a branch's failure is not a
regression on `main`. Removing the label stops the runs.

## Inputs and secrets

| Input             | Default                               | Meaning                                                         |
| ----------------- | ------------------------------------- | --------------------------------------------------------------- |
| `checks`          | required                              | a JSON array of checks, described below                         |
| `setup`           | empty                                 | a command run once before the checks, such as `npm ci`          |
| `node-version`    | `CI_NODE_VERSION`, or `24` when unset | the Node major                                                  |
| `runs-on`         | `nightly`                             | the runner label                                                |
| `retry`           | `1`                                   | how many more times a failing check runs, from 0 to 5           |
| `timeout-minutes` | `240`                                 | the limit for the whole job                                     |
| `fetch-depth`     | `1`                                   | the commits the checkout fetches; `0` fetches the whole history |
| `report`          | `true`                                | `false` writes the job summary alone, even on a scheduled run   |
| `report-assignee` | empty                                 | a forge login the report issue is assigned to                   |

Each entry of `checks` is a JSON object with these fields:

| Field               | Meaning                                                                         |
| ------------------- | ------------------------------------------------------------------------------- |
| `name`              | required: the check's name, unique, on one line; it keys the check's issue      |
| `command`           | required: a bash command, run with `-eo pipefail` like a workflow `run:` step   |
| `timeout-minutes`   | the limit for one attempt, 120 by default                                       |
| `working-directory` | a path inside the checkout where the command runs, the checkout root by default |
| `kind`              | `gate` by default, or `report` for a check that never fails the job             |

The name `Setup` belongs to the setup command. Renaming a check gives it a new
issue title, so its open issue no longer matches.

The caller hands over secrets by name and never uses `secrets: inherit`:

| Secret                           | Meaning                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RELEASE_BOT_TOKEN`              | the release bot's personal access token on the forge, with `write:issue`. Only the reporter receives it. A pull-request run does not use it.            |
| `PACKAGE_BUILD_GITHUB_API_TOKEN` | optional: a read-only GitHub token. The setup and the checks receive it under this name, and package-build reads it to raise its GitHub API rate limit. |

## What a run does

The job checks out the repository and sets up Node. Then it runs the setup
command and each check in turn, each in its own process. One failing check does
not stop the others. When the setup fails, every check is skipped and the setup
is reported as a check named `Setup`.

Each attempt's output goes to the job log in a section named after the check.
The log records when each attempt starts and ends and how long it took. A
failing attempt runs again up to `retry` more times. A check that fails and then
passes on a retry is flaky. A flaky check does not fail the job.

The job summary holds a table with each check's result, duration and number of
attempts. The reporter then adds its own lines. The job fails when the setup or
any gate check failed, after the report is written.

## Issues

The reporter files one issue for each failing check, not one for each night. Its
title is `Nightly check failed: <repository>: <check>`, such as
`Nightly check failed: package-build: Tests`. The reporter finds an open issue
by that exact title.

- **A check fails and has no open issue.** The reporter files one with the
  labels `type/bug`, `area/tests` and `flag/regression`, so the work queue picks
  it up. The issue gives the command, the result, the duration, the run link,
  the commit, the commits since the last green night and the last 60 lines of
  the log.
- **A check fails and has an open issue.** The reporter adds a comment with the
  same details.
- **A check is flaky.** The reporter comments on its open issue, which stays
  open. With no open issue, the flaky check is listed in the job summary and no
  issue is filed.
- **A check passes and has an open issue.** The reporter comments and closes the
  issue.

The last green night is the latest successful run of the same caller workflow on
the default branch. The commit range runs from that night's commit to tonight's.
The issue lists up to 20 of those commits and links the full comparison.

The log tail is redacted before it leaves the job. The reporter replaces the
value of every environment variable whose name marks it as a credential, such as
a name containing `TOKEN` or `PASSWORD`. It also replaces any text with a
credential's shape: a known token prefix, an `Authorization` header, a `token=`
pair, the password in a URL or a private key block. The runner redacts the
whole output before it cuts a long line, so a cut never keeps part of a
credential. The issue token is never printed.

Each issue and comment gives the check's duration. It also gives the median
duration of the last seven green nights. When tonight's duration is more than
1.5 times that median, the comment carries a warning line, and the job summary
repeats it. The durations of earlier nights come from the job logs of those
runs, where the runner prints one result line for each check. With fewer than
three earlier green nights on record, no trend is given.

Only a scheduled or manual run on the default branch writes to the forge. All
requests go to the forge's own API, and every link in an issue comes from the
addresses the forge returns.

The reporter may lack forge access: no issue token was passed, or the forge
cannot read the repository or its open issues. On a night when no gate check
failed, that is a warning, and the job does not fail. On a night when the setup
or a gate check failed, it is an error, because the failure issue cannot be
filed.

## Report checks

A report check lists findings for a person to review, and it never fails the
job. A gate check is the ordinary kind: its failure fails the job and files an
issue. The `kind` field of a check picks one. It is `"gate"` by default and
`"report"` for a report check.

A whole-corpus reference check suits the report kind. Such a check finds, for
example, a note that names an item no note defines. That finding may be
intentional, so it asks a question instead of stopping a build.

The command prints each finding as one line that starts with `warning:`. The
runner keeps those lines without the prefix. Leading spaces and colour codes do
not matter. A finding printed twice is kept once. Every other line goes to the
job log alone. The exit code does not matter when the command prints a finding.

A report check runs once, because `retry` does not apply to it. The runner
records one finding that starts with `report check could not run:` in these
cases:

- the working directory does not exist;
- the command times out or is stopped by a signal;
- the command exits 126 or 127, the shell's codes for a command it cannot run;
- the command exits non-zero without printing a finding.

That finding gives the reason and the last line of the output. The runner also
marks the check as interrupted, so the reporter treats its list as partial.

This caller runs the tests as a gate check and a reference check as a report
check:

```yaml
with:
    setup: npm ci
    report-assignee: <login>
    checks: |
        [{ "name": "Tests", "command": "npm test", "timeout-minutes": 60 },
         { "name": "References", "command": "node utils/check-references.mjs", "kind": "report" }]
```

`<login>` is the forge login of the person who reads the report, such as the
repository's owner. Without `report-assignee`, the report issue has no
assignee.

### Located warnings

A command that prints located diagnostics, such as the `package-build` lint
and link commands, opts in with `"diagnostics": "located"` on its report check.
The runner then reads a line like this as a finding:

```text
content/Rules/Fire.md:3:5: warning: no note is named Torch [config.exception-unused]
```

The finding is `content/Rules/Fire.md:3:5: no note is named Torch
[config.exception-unused]`. It keeps the path, the position, the message and the
rule, so `config.exception-unmatched` and `config.exception-unused` reach the
standing report like any other warning. The line and column are optional. A
tool that knows no position prints the path alone, as in
`content/Rules/Fire.md: warning: text`, and the finding keeps that path. A
plain `warning:` line still counts.
Every other line goes to the job log alone: a located `error:`, a stack trace,
other output on stderr and a failed TAP assertion are not findings.

A located check is interrupted when it does not run to the end. It is
interrupted when it exits with any non-zero status, times out or is stopped by a
signal, even after it printed findings. Its report section then starts with a
`report check could not run:` finding, resolves nothing, and the reporter keeps
the check's last whole list. A missing input, a setup that failed and a build
that crashed therefore stay visible. They never turn into reference findings
and never file an issue.

A check that must fail the job when the build itself breaks stays a gate. A
caller runs the build as a gate check and the reference pass as a located
report check:

```yaml
with:
    checks: |
        [{ "name": "Build", "command": "npm run build:db" },
         { "name": "Links", "command": "npm run --silent lint:content-links",
           "kind": "report", "diagnostics": "located" }]
```

A repository opts in by adding `"kind": "report"` and `"diagnostics":
"located"` to each reference command. A command that already prints `warning:`
lines needs only `"kind": "report"`.

### The report issue

The reporter keeps one standing issue for all of a repository's report checks.
Its title is `Nightly reference report`. Its labels are `type/task`,
`area/tests` and `nightly-report`. The reporter files the issue when no open
issue has that title. It never closes the issue and never comments on it.

Each scheduled or manual run on the default branch replaces the issue's body.
The body has one section for each report check, in the order of `checks`. A
section holds these parts:

- the count of findings, and how many are new since the last night;
- up to 50 findings, the new ones first and marked **new**;
- when there are more, a line with the count of the rest and the run link;
- up to 20 findings resolved since the last night, struck through.

Each finding is an inline code span. A name such as `@someone` or `#4` inside a
finding therefore neither mentions a person nor links an issue. A night with no
findings writes `No findings.` at the top. A `History` table at the end gives
the counts of the last seven nights: findings, new and resolved.

The body carries the findings that the next night compares against. They sit
in a hidden HTML comment, which keeps up to 20,000 characters of finding text
across all checks. A finding is new when the last night's comment held every
finding of its check and not this one. When the comment held only part of a
check's findings, or none, no finding of that check is marked new. The
`History` table then shows `not known` in the `New` column. A finding is
resolved when the last night held it and tonight's whole list does not.

An interrupted check, one that did not run to the end, resolves no finding. Its
section says that the list may be partial. The hidden comment keeps the check's
last whole list, so the next night compares against that list.

The next night replaces any hand edit to the body. A body without the hidden
comment starts the comparison again. A check removed from `checks` drops out of
the report the next night.

A failure to write the report issue is a warning in the job log and the job
summary, and it never fails the job on its own. A night whose setup failed runs no report
check and leaves the report issue as it was. A pull-request run lists each
report check's count in the job summary and writes nothing. A gate check in the
same run files its own issue, as the section on issues describes.

## The callers

Each repository below has slow checks that run more than 8 minutes. Each section
names the setup and the checks its caller passes.

### package-build

The check is the whole test suite, `npm test`. The book, map and manual tests
need Typst, GraphViz, and Texinfo with TeX. The caller's setup runs `npm ci` and
then `node ci/benchmark-prerequisites.mjs`. That helper runs the install steps
of the Build & Test workflow, so both jobs test against the same tools. Each
step installs its tool only when the runner lacks it.

```yaml
with:
    setup: |
        npm ci
        node ci/benchmark-prerequisites.mjs
    checks: |
        [{ "name": "Tests", "command": "npm test", "timeout-minutes": 60 }]
```

### fonts

The check is `tools/check.py`, which reads the built fonts. The setup installs
the Node and Python dependencies and builds the fonts, exactly as the
pull-request job does before it runs the check.

```yaml
with:
    setup: |
        npm ci
        python3.13 -m venv .venv
        .venv/bin/pip install -r requirements.txt
        SOURCE_DATE_EPOCH=1767225600 PATH="$PWD/.venv/bin:$PATH" ./build.sh
    checks: |
        [{ "name": "Check the fonts", "command": ".venv/bin/python tools/check.py", "timeout-minutes": 60 }]
```

### thalorna

Thalorna has two checks: the utility tests and the font lexicon guards. The
utility tests read pinned revisions with `git show`, so the checkout fetches the
whole history. Both checks read the fonts release pinned in
`package-build.config.yaml`. The lexicon guard also reads a checkout of the
fonts repository at the revision that `FONTS_REVISION` names in `lint.yml`, and
the guard's Python packages.

```yaml
with:
    fetch-depth: 0
    setup: |
        npm ci
        node utils/font-pin.mjs
        rev=$(sed -n 's/^ *FONTS_REVISION: *//p' .gitea/workflows/lint.yml)
        git init "$RUNNER_TEMP/fonts"
        git -C "$RUNNER_TEMP/fonts" fetch --depth 1 https://github.com/HeroicLands/fonts.git "$rev"
        git -C "$RUNNER_TEMP/fonts" checkout --detach FETCH_HEAD
        grep -iE '^(fonttools|uharfbuzz|pillow|pyyaml|ufoLib2)==' "$RUNNER_TEMP/fonts/requirements.txt" > "$RUNNER_TEMP/guard-requirements.txt"
        python3 -m venv "$RUNNER_TEMP/venv"
        "$RUNNER_TEMP/venv/bin/pip" install --quiet -r "$RUNNER_TEMP/guard-requirements.txt"
    checks: |
        [{ "name": "Run the utility tests", "command": "node --test 'utils/**/*.test.mjs' 'contrib/**/*.test.mjs'", "timeout-minutes": 45 },
         { "name": "Shape every lexicon form", "command": "node utils/font-lexicon-inputs.mjs \"$RUNNER_TEMP/font-lexicon-inputs.json\" && \"$RUNNER_TEMP/venv/bin/python\" utils/font-lexicon-guard.py --fonts \"$RUNNER_TEMP/fonts\" --input \"$RUNNER_TEMP/font-lexicon-inputs.json\"", "timeout-minutes": 45 }]
```

The setup reads the fonts revision from `lint.yml`, so both jobs check the same
fonts.

## Tests

The runner's tests run real shell commands in a temporary checkout. The
reporter's tests run against a fake Gitea, an HTTP server that keeps issues,
labels, runs and job logs in memory. The report issue's body is tested from
fixtures. `ci/nightly-checks.test.mjs` holds the workflow's inputs, secrets,
pinned actions, runner label and permissions, and the callers above.

```bash
npm ci --prefix ci
node --test actions/nightly-checks/*.test.mjs actions/nightly-report/*.test.mjs ci/nightly-checks.test.mjs
```
