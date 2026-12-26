<!-- SPDX-License-Identifier: CC-BY-SA-4.0 -->

# GitHub snapshots

Each public repository on GitHub holds one commit for each release, built from
the forge. It does not hold the forge's commit history. The forge keeps the full
history, and GitHub is a read-only copy of what was released. The shared
workflow `.gitea/workflows/github-snapshot.yml` builds these commits and pushes
them. It runs on the forge through the action `actions/github-snapshot`.

## What GitHub shows

A snapshot commit is a commit built for GitHub alone. It has these parts:

- **Tree.** The tree is exactly the tree of the tagged release on the forge.
  `CHANGELOG.md` is part of that tree, so the release notes are on GitHub.
- **Parent.** The parent is the snapshot of the previous release in version
  order. The first release's snapshot has no parent.
- **Message.** The message is exactly `Release v<version>`, for example
  `Release v25.13.27`. It has no body and no trailers.
- **Author and committer.** Both are `HeroicLands <noreply@heroiclands.org>`.
  Both dates are the committer date of the tagged forge commit.
- **Tag.** The release tag on GitHub is a lightweight tag that names the
  snapshot commit.

GitHub's `main` is the newest snapshot. The GitHub Release keeps its own body,
which the repository's `.github/workflows/release.yml` writes from the tag.

A repository without releases gets a snapshot of `main` instead. The workflow
builds one each day, but only when the tree of `main` changed since the last
snapshot. Its message is exactly `Snapshot <YYYY-MM-DD>`.

## What the job does

The job checks out the forge repository with its whole history. It then works
in one of three modes.

1. **`release`** snapshots the tag that started the run. The snapshot's parent
   is the snapshot of the tag before it in version order. That earlier
   snapshot must already exist, or the run fails and names the tag.
2. **`daily`** snapshots the forge's `main` when its tree differs from the last
   snapshot's tree. When the tree is the same, the run makes no commit.
3. **`backfill`** builds a fresh chain, one snapshot for each release tag,
   oldest version first. A repository without release tags gets one snapshot of
   `main`. The chain replaces GitHub's `main`, and each GitHub tag moves to its
   snapshot.

The job fetches the forge's `main` by name. It never reads the checkout's
`HEAD`. A run started by hand from another branch therefore still publishes
`main`. When the forge has no `main`, the run fails and pushes nothing.

### The inventory of other refs

A backfill replaces only GitHub's `main` and the release tags. Other GitHub refs
can still hold the forge's history. Examples are the `archive/...` branches an
old push mirror created, working branches, and tags that are not release tags.

Before it writes anything, a backfill lists every such ref in the job summary,
under "GitHub refs outside the snapshot chain". The list holds each GitHub
branch other than `main`. It also holds each GitHub tag that is not one of the
release tags the backfill re-points. A tag that matches `tag-pattern` but names
no `X.Y.Z` version is on the list too.

The input `delete-other-refs` decides what happens to those refs.

- **`false`, the default.** The backfill pushes `main` and the tags and deletes
  nothing. The summary and the log say that the listed refs still expose the
  forge's history.
- **`true`, with `force: true`.** The backfill pushes the chain first. It then
  deletes every listed ref in a second push, in the same run.
- **`true`, without `force: true`.** The run fails before it pushes anything.

The job pushes GitHub's `main` and the tag together in one atomic push. Either
both refs move or neither does. The GitHub release workflow starts from the tag,
so it publishes to npm from the snapshot commit.

The job records each snapshot on the forge, under `refs/snapshots/<tag>`. A
snapshot of `main` is recorded under `refs/snapshots/main`. A record is an
annotated tag object. It points at the snapshot commit, and its message names
the forge commit as `forge-commit <id>`. The records make a rerun safe: a rerun
finds the record, pushes nothing that GitHub already holds and makes no new
commit. The chain can be rebuilt from the forge alone, because every snapshot
commit is reachable from a record.

Building the same release snapshot twice gives the same commit id. The message,
the identity and the dates come only from the forge commit and the version. A
run that pushes to GitHub and then fails to write its record is therefore safe
to rerun.

A daily snapshot's message carries the date of its run, so a rerun on a later
day would build a different commit. A daily run therefore looks at GitHub's
`main` before it builds anything. GitHub's `main` may be a snapshot that an
earlier run published but did not record. Such a commit is not the recorded
snapshot, and its message starts with `Snapshot `. Its author and committer are
the snapshot identity, and it has the recorded snapshot as an ancestor. The run
records that commit at once, before it pushes anything. The record names the
commit on the forge's `main` with the same tree and committer date. When the
tree of the forge's `main` is unchanged, the run pushes nothing more. When the
forge's `main` has changed since the failed run, the new snapshot has the
recorded commit as its parent. GitHub's `main` then gains two snapshots in
order.

## What the job never does

- It never pushes forge commits, forge tag objects or commit messages to GitHub.
- It never pushes a snapshot that does not descend from GitHub's `main`, and it
  never moves a tag that already exists on GitHub. Only a backfill with
  `force: true` does either.
- It never writes a ref on GitHub other than `main` and the release tags. Only
  a backfill with `force: true` and `delete-other-refs: true` deletes other
  GitHub refs.
- It never writes a ref on the forge outside `refs/snapshots/`.
- It never puts the GitHub credential in a command argument, a remote URL or
  the log. The credential reaches git through an askpass helper that reads it
  from the environment.

## The callers

A release repository calls the workflow when a release tag reaches the forge.
The release workflow pushes the tag with the release bot's token, so the push
starts this caller.

```yaml
# .gitea/workflows/github-snapshot.yml, in a repository with releases
name: GitHub snapshot

on:
  push:
    tags: ["v*"]
  workflow_dispatch:
    inputs:
      mode:
        description: release, daily or backfill
        required: true
        default: release
      tag:
        description: The release tag in release mode
        required: false
        default: ""
      force:
        description: Force the backfill's push to GitHub
        type: boolean
        default: false
      delete-other-refs:
        description: Delete the other GitHub refs the backfill lists
        type: boolean
        default: false

permissions:
  contents: read

jobs:
  snapshot:
    uses: HeroicLands/.github/.gitea/workflows/github-snapshot.yml@main
    with:
      mode: ${{ inputs.mode || 'release' }}
      tag: ${{ inputs.tag || '' }}
      force: ${{ inputs.force || false }}
      delete-other-refs: ${{ inputs.delete-other-refs || false }}
    secrets:
      GH_PUSH_TOKEN: ${{ secrets.GH_PUSH_TOKEN }}
      RELEASE_BOT_TOKEN: ${{ secrets.RELEASE_BOT_TOKEN }}
```

A repository without releases calls it on a schedule.

```yaml
# .gitea/workflows/github-snapshot.yml, in a repository without releases
name: GitHub snapshot

on:
  schedule:
    - cron: "40 6 * * *"
  workflow_dispatch:
    inputs:
      mode:
        description: daily or backfill
        required: true
        default: daily
      force:
        description: Force the backfill's push to GitHub
        type: boolean
        default: false
      delete-other-refs:
        description: Delete the other GitHub refs the backfill lists
        type: boolean
        default: false

permissions:
  contents: read

jobs:
  snapshot:
    uses: HeroicLands/.github/.gitea/workflows/github-snapshot.yml@main
    with:
      mode: ${{ inputs.mode || 'daily' }}
      force: ${{ inputs.force || false }}
      delete-other-refs: ${{ inputs.delete-other-refs || false }}
    secrets:
      GH_PUSH_TOKEN: ${{ secrets.GH_PUSH_TOKEN }}
      RELEASE_BOT_TOKEN: ${{ secrets.RELEASE_BOT_TOKEN }}
```

A repository whose tags do not start with `v` passes its pattern as
`tag-pattern`, in `git tag --list` form.

## Inputs and secrets

| Input               | Default                      |                                                                                              |
| ------------------- | ---------------------------- | -------------------------------------------------------------------------------------------- |
| `mode`              | required                     | `release`, `daily` or `backfill`                                                             |
| `tag`               | the tag that started the run | the release tag in `release` mode                                                            |
| `tag-pattern`       | `v*`                         | the pattern of release tags                                                                  |
| `force`             | `false`                      | `true` force-pushes a backfill; ignored in other modes                                       |
| `delete-other-refs` | `false`                      | `true`, with `force: true`, deletes the GitHub refs a backfill lists; ignored in other modes |

| Secret              |                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------- |
| `GH_PUSH_TOKEN`     | a GitHub credential with contents read and write on the repository of the same name |
| `RELEASE_BOT_TOKEN` | the release bot's forge token; it checks out the tree and pushes `refs/snapshots/*` |

The GitHub secret is named `GH_PUSH_TOKEN` because the forge refuses a secret
name that starts with `GITHUB_`.

The GitHub repository is always the one with the caller's own full name. The
workflow takes no repository input.

## Foundry releases

A Foundry package repository makes its GitHub Release in the shared workflow
`release-foundry-package.yml`. The workflow's "Create GitHub Release" step
runs the action `actions/github-release`. Foundry installs and updates read
their files from that Release.

The step waits until the release tag is on GitHub. The caller's input
`github-release-mode` says what the step waits for.

- **`mirrored`, the default.** GitHub's tag must name the forge commit. The
  push mirror delivers such a tag. A snapshot tag names the snapshot commit,
  so this mode fails once the mirror is off.
- **`snapshot`.** GitHub's tag must name a commit whose tree equals the tree
  of the forge tag. A snapshot commit has exactly that tree, so a snapshot tag
  passes. A tag from the push mirror names the forge commit itself, so it
  passes too.

The release run pushes the tag to the forge. That push also starts the
repository's `github-snapshot.yml`. The two runs are independent, so the
release step polls GitHub for the tag. In `snapshot` mode it waits up to 30
minutes. When GitHub's tag has another tree, the step fails at once. The
message names the tag, both tree ids and the time waited. When no tag arrives
in time, the step fails and says the snapshot job has not pushed it.

A failed release is re-run after the snapshot is on GitHub. The re-run finds
the tag on HEAD and resumes the release. A re-run pushes no tag, so it starts
no snapshot run. A failed snapshot run is therefore re-run by hand first, in
`release` mode for the tag.

The caller sets the mode in its `.gitea/workflows/release.yml`:

```yaml
jobs:
  release:
    uses: HeroicLands/.github/.gitea/workflows/release-foundry-package.yml@<commit>
    with:
      package-kind: system
      github-release-mode: snapshot
```

## Turning it on for a repository

The owner takes these steps once for each repository, in this order.

1. Add the caller workflow above to the repository and merge it.
2. Add the secret `GH_PUSH_TOKEN` on the forge. It is the GitHub credential the
   push mirror uses today, with contents read and write. The secret can sit on
   the repository or on the organization.
3. In a Foundry package repository, switch the release caller to
   `github-release-mode: snapshot` and merge it, as
   [Foundry releases](#foundry-releases) shows. The caller's pin must name a
   commit of `release-foundry-package.yml` that has the input. This step comes
   before the mirror goes off. Without it, the next release fails to make its
   GitHub Release. Other repositories skip this step.
4. Turn off the forge's push mirror for the repository, under Settings →
   Repository → Mirror Settings. A mirror that stays on pushes the forge history
   back over the snapshots.
5. Run the caller by hand with `mode: backfill`, `force: true` and
   `delete-other-refs` left `false`. The run replaces GitHub's `main` with the
   chain of snapshots and moves every release tag to its snapshot. GitHub
   Releases stay attached, because they are attached by tag name.
6. Check GitHub's history. It lists one commit for each release, each with the
   message `Release v<version>`.
7. Read the run's job summary. It lists every GitHub branch other than `main`
   and every GitHub tag that is not a release tag. Each listed ref still exposes
   the forge's history.
8. Run the caller again with `mode: backfill`, `force: true` and
   `delete-other-refs: true`. Setting `delete-other-refs` is the owner's
   approval to delete every listed ref. The run deletes them after the chain is
   in place.

After the backfill, each new release tag runs the caller in `release` mode. A
repository without releases runs it each day in `daily` mode.

The backfill rewrites GitHub's public history. Existing npm provenance
attestations name the replaced commit ids. Those commits leave GitHub's `main`,
but GitHub can still serve them by id.

## Tests

`actions/github-snapshot/github-snapshot.test.mjs` runs offline with
`node --test`. It builds a forge, a checkout and a bare repository standing in
for GitHub in temporary directories, and never reaches a real remote.

`actions/github-release/github-release.test.mjs` tests the `snapshot` mode
against a local stand-in for GitHub's API. It covers a tag with the forge
tag's tree, a tag with another tree, a tag that never arrives, and the
unchanged `mirrored` mode.
