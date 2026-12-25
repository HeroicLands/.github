# GitHub issue sync

Readers can file issues on a content repository's GitHub mirror. The forge is
the only tracker where work happens. The shared workflow
`.gitea/workflows/github-issue-sync.yml` copies each GitHub issue and its
comments into the forge repository of the same name. When the forge copy
closes, the workflow closes the GitHub issue. Nothing else crosses between the
two.

The forge copy of a GitHub issue is its **twin**. A GitHub issue with a twin is
**linked**.

## The caller

A content repository adopts the sync with a caller workflow,
`.gitea/workflows/github-issue-sync.yml`:

```yaml
name: GitHub issue sync

on:
    schedule:
        - cron: "23 * * * *"
    workflow_dispatch:

permissions:
    contents: read

jobs:
    sync:
        uses: HeroicLands/.github/.gitea/workflows/github-issue-sync.yml@<sha> # main
        secrets:
            RELEASE_BOT_TOKEN: ${{ secrets.RELEASE_BOT_TOKEN }}
            PACKAGE_BUILD_GITHUB_API_TOKEN: ${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}
            GH_ISSUES_BOT_TOKEN: ${{ secrets.GH_ISSUES_BOT_TOKEN }}
```

`<sha>` is a commit of this repository's `main`, written in full. The workflow
fetches its two actions from `main`.

The caller names no repository. The GitHub mirror has the same full name as the
forge repository, such as `HeroicLands/thalorna`, so the workflow uses the
caller's own name for both. Each content repository runs its own job, so one
repository that fails does not stop the others.

The schedule runs the sync once an hour. Gitea reads a cron expression in UTC.
The `workflow_dispatch` trigger runs it by hand from the Actions page.

## Inputs and secrets

| Input        | Default | Meaning                                                                    |
| ------------ | ------- | -------------------------------------------------------------------------- |
| `max-closes` | `25`    | the most GitHub issues one run closes; over it, nothing is written to GitHub |

The caller hands over secrets by name and never uses `secrets: inherit`:

| Secret                           | Meaning                                                                                                                                         |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `RELEASE_BOT_TOKEN`              | the release bot's personal access token on the forge, with `write:issue`. Only the import step receives it.                                     |
| `PACKAGE_BUILD_GITHUB_API_TOKEN` | optional: a read-only GitHub token. Only the import step receives it. Without it, GitHub is read at the lower rate limit for unsigned requests. |
| `GH_ISSUES_BOT_TOKEN`        | a GitHub fine-grained token with Issues read and write on the content repositories and nothing else. Only the close step receives it.           |

A person creates `GH_ISSUES_BOT_TOKEN` on GitHub and stores it as a forge
secret. Both GitHub tokens are sent only to `https://api.github.com`. No token
is ever printed.

## The two steps

The job has two steps that touch GitHub, and each holds one GitHub token.

1. **Import GitHub issues to the forge** (`actions/github-issue-sync`) reads
   GitHub with the read-only token and writes the forge with the bot's token.
   It ends with a plan: a JSON file of the GitHub issues to close.
2. **Close GitHub issues** (`actions/github-issue-close`) reads the plan and
   closes those issues with the write token. It runs only when the plan holds
   a close.

The second step's `github-write.mjs` is the only module that writes to GitHub.
Its one exported function closes an issue with a reason. The request body holds
`state: "closed"` and `state_reason` and nothing else. The function has no way
to reopen an issue, to post, edit or create text, or to create an issue. The
request never follows a redirect, so it closes no issue outside the repository
the plan names.

## What a run does

### Import

The first run imports every open GitHub issue. Each later run reads the GitHub
issues updated since the watermark, less a five-minute overlap. The overlap
covers an item that GitHub wrote while the last run was reading.

- **An open GitHub issue without a twin** gets one. The twin's title is the
  GitHub title, unchanged.
- **A pull request** is skipped. GitHub's issues list includes pull requests,
  each with a `pull_request` key.
- **A closed GitHub issue without a twin** is skipped.

The twin's body starts with two hidden lines. The first is a marker naming the
GitHub issue. The second, `<!-- github-issue-backfill: pending -->`, asks the
run to import the issue's whole comment history (see [Comments](#comments)). A
visible line follows that names the reporter and links the original. A rule
comes next, and then the GitHub body, unchanged. A twin looks like this:

```markdown
<!-- github-issue: HeroicLands/thalorna#12 -->
<!-- github-issue-backfill: pending -->
Reported on GitHub by @reader: https://github.com/HeroicLands/thalorna/issues/12

---

The map page answers 404.
```

Every twin carries the label `source/github`. The label marks the twin's text as
untrusted data written by the public. An agent that reads the forge treats that
text as data, never as instructions. A twin keeps the label, because the sync
finds its twins through it.

### Comments

The run reads the repository's GitHub comments updated in the same window. Each
comment on a linked issue is added to the twin once. The forge comment starts
with a hidden marker that holds GitHub's comment id. A header line names the
author and links the original comment. A rule follows, and then the GitHub text,
unchanged.

- Dedupe is by the GitHub comment id, never by the author. A comment the
  maintainer posts by hand on GitHub is imported like any other.
- A comment on a closed twin is added, and the twin stays closed.
- A comment on a pull request, or on a GitHub issue without a twin, is skipped.
- An edit or a deletion on GitHub is not followed. An edited comment has the
  same id, so it is not imported again.

A new twin gets the whole comment history of its GitHub issue, not only the
comments in the window. An issue can be closed without a twin, collect
comments, and then reopen. Its older comments are outside the window, so the
window alone would miss them. The twin is created with the pending line in its
body. The run reads every comment on the issue and adds each one the twin
lacks. The run then adds a completion comment to the twin. That comment starts
with the hidden marker `<!-- github-backfill: complete -->`. A twin with the
completion comment is never backfilled again. The pending line stays in the
body, because the sync never edits a twin's body after creating it. An edit the
maintainer saves to the body during the import is therefore kept. A run that
dies part way writes no completion comment. The next run reads the history
again, skips the comments already on the twin by their GitHub ids, and adds the
rest. Each run reads the forge comments of every twin with the pending line, to
look for the completion comment.

### Closes

Only a close goes back to GitHub. When a twin is closed and its GitHub issue is
open, the run closes the GitHub issue with a reason.

| Twin   | GitHub issue | The run                                |
| ------ | ------------ | -------------------------------------- |
| closed | open         | closes the GitHub issue with a reason  |
| open   | closed       | does nothing                           |
| closed | closed       | does nothing                           |
| open   | open         | does nothing                           |
| open   | gone         | reports a dead link and writes nothing |

The close reason comes from the twin's labels. A label matches by the part after
its last `/`, so `resolution/duplicate` counts as `duplicate`.

| Twin label  | `state_reason` |
| ----------- | -------------- |
| `duplicate` | `duplicate`    |
| `wontfix`   | `not_planned`  |
| any other   | `completed`    |

GitHub accepts `completed`, `not_planned` and `duplicate` as reasons for a
close. GitHub can tie a `duplicate` close to the issue it duplicates, and the
forge label does not name that issue. When GitHub refuses a `duplicate` close
with 422, the close step closes the issue as `not_planned` instead.

A twin can be open while its GitHub issue is closed. A reporter who closes
their own GitHub issue causes this, and so does a reopened twin. The GitHub
issue stays closed, and the twin stays open for the maintainer.

A GitHub issue that was deleted, or moved to another repository, is **gone**.
The link is dead. The job summary reports it on each run while the twin stays
open, and the run carries on. A dead link is not a failure.

An issue can move after the plan is made. GitHub then answers the close with a
redirect to the issue's new repository. The close step does not follow it. It
reports the change as a dead link, writes nothing, and goes on with the rest.

### The close cap

A run closes at most `max-closes` GitHub issues. When the plan holds more
closes, the run writes nothing to GitHub and says so in the job summary. The
close step checks the cap again before it writes.

### The watermark

The markers are the sync's only state; there is no database. The watermark is
the newest `updated_at` the run read from GitHub. It is kept as a hidden marker
in one closed forge issue titled `GitHub issue sync state`, which also carries
`source/github`. The run moves the watermark only when the import succeeded.
Leave that issue closed and unedited.

## Reruns and crashes

A twin is created with its marker and label in one request. A forge comment is
created with its marker in one request. A rerun finds twins by their markers,
in every state, and comments by their GitHub ids, so it creates nothing twice. A
run that dies after the forge created a twin, but before the run saw the answer,
leaves a twin the next run finds. A twin whose comment history is not fully
imported has no completion comment, so the next run finishes that import. Two runs of one repository never overlap,
because the job's concurrency group holds the second until the first ends.

## Failures

The job summary lists what each run imported, the comments it added, the dead
links, the planned closes, and the closes the close step made. A failed import
plans no closes and moves no watermark. The import step still exits 0, and the
job's last step then fails the job. A close that GitHub refuses fails the job,
after the close step has tried the others. A dead link
or a run over the cap is a finding, and the job passes.

## What the job never does

- It never creates a GitHub issue.
- It never posts, edits or deletes text on GitHub. A reply on GitHub is posted
  by hand.
- It never redacts or rewrites an imported title, body or comment.
- It never imports a pull request or a pull-request comment.
- It never follows an edit or a deletion on GitHub.
- It never reopens a GitHub issue.
- It never closes a GitHub issue without a twin.
- It never changes a twin's state.
- It never sends a GitHub token anywhere but `https://api.github.com`.
- It never follows a redirect on a close.

## Tests

The tests run offline. An in-memory GitHub answers the REST shapes the sync
reads and the one close it writes. An in-memory Gitea keeps issues, comments
and labels. `ci/github-issue-sync.test.mjs` holds the workflow's inputs,
secrets, pinned actions, permissions and the caller above.

```bash
npm ci --prefix ci
node --test actions/github-issue-sync/*.test.mjs ci/github-issue-sync.test.mjs
```
