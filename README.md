# HeroicLands org defaults

Shared GitHub configuration for the HeroicLands organisation: Actions every
repository uses, and community health files GitHub falls back to when a
repository has none of its own.

Nothing here is published to npm. The build toolchain,
[`package-build`](https://github.com/HeroicLands/package-build), delivers a
single command line and is scoped by what it *reads*: the content tree, `lang/`,
`styles/`, `src/`, the assets and the manifest. Repository governance is none of
those, which is what this repository is for.

## `scripts/update-header.py`

This script gives the source files of the HeroicLands repositories one identical
three-line header, written in each file's own comment style:

```text
This file is part of HeroicLands.
Copyright (c) 2024-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
SPDX-License-Identifier: GPL-3.0-or-later
```

It runs by hand only. No workflow, hook or nightly job calls it.

```sh
python3 scripts/update-header.py                       # dry run: counts and 5 example diffs per repository
python3 scripts/update-header.py --year 2027 --write   # edit the files
python3 scripts/update-header.py --check               # exit 1 if any file differs; writes nothing
python3 scripts/update-header.py --repo /path/to/repo  # one or more repositories (repeatable)
```

- The default repositories are the checkouts directly under `/Volumes/Data/src/HeroicLands`, except `earth-wordlists`, `dnd5e-compat` and `hl-harn.worktrees`.
- Only tracked files are read. `--write` refuses a repository with uncommitted changes unless `--force` is given.
- A file that has a header gets the canonical one. A source file without one gets one added. A second run changes nothing.
- The files covered are `.js .mjs .cjs .ts .mts .cts .tsx .jsx .py .sh .el .css .scss .hbs` and extensionless files that start with `#!`. A shebang stays on line 1.
- Markdown, JSON, YAML, HTML, generated and vendored files, fixtures, `.min.` and `.d.ts` files, and the paths `node_modules`, `build`, `dist`, `vendor`, `.claude`, `.changeset` and `assets/content` are left alone.
- Files under any `.githooks/` directory are skipped with the reason `installed hook copy`. They are installed copies of the canonical `githooks/` set, and the `actions/githooks` check compares them byte for byte with it, so a header edit would fail that check. The canonical `githooks/` sources in this repository are processed like any other file.
- A file whose copyright line names someone else is skipped and listed.
- A file that already has a header keeps the first year that header shows. A file that gets a new header shows the year of its first commit. The first year is never before 2024 and never after the last year. `--git-first-year` uses the first-commit year for every file.
- The SPDX identifier is kept from the old header. A file with none gets `GPL-3.0-or-later`, or `OFL-1.1` in the `fonts` repository.

Run the tests with `python3 -m unittest discover -s scripts -p 'test_*.py'`.

## `actions/dependency-cache`

The [dependency snapshot helper](actions/dependency-cache/README.md) inventories
and restores reviewed, exact dependency caches for offline builds.

## Local git hooks and `actions/githooks`

`githooks/` is the canonical set copied unchanged into each repository’s
`.githooks/`. Both hooks run with POSIX `sh`, Git and standard POSIX utilities;
they need no Node, npm or Python installation. The message hook needs an
available UTF-8 locale to recognize Unicode decoration while preserving prose.
It uses the inherited UTF-8 locale or selects an installed UTF-8 locale within
its own process, including when the caller uses `LC_ALL=C`. If none is available,
it asks for one to be installed or enabled and refuses the commit.

- `pre-commit` refuses commits on `main` and `master`. Feature branches and
  detached HEAD are allowed. `git config hooks.protectedBranch false` or
  `git config hooks.allowCommitOnMain true` disables this guard for a clone.
- `commit-msg` applies the bounded assistant-credit grammar documented under
  `actions/no-attribution` below. Ordinary prose and human coauthor identities
  pass. Git comment lines and everything after its verbose-diff scissors line
  are ignored. `git config hooks.noAttribution false` disables this local guard.

Install or refresh the tracked copy from the canonical repository:

```sh
canonical=$(mktemp -d)
git clone --depth 1 https://github.com/HeroicLands/.github.git "$canonical"
mkdir -p .githooks
cp "$canonical"/githooks/* .githooks/
chmod +x .githooks/commit-msg .githooks/pre-commit
rm -rf "$canonical"
git config core.hooksPath .githooks
```

Commit `.githooks/` with its executable bits. When refreshing, remove any extra
files the drift check reports. Run `git config core.hooksPath .githooks` from the
repository’s native setup step so each new clone installs the hooks. A repository
that uses npm can include that command in its `prepare` script; a repository
without npm can put it in its setup shell script. Local configuration applies
to this clone. `git commit --no-verify` bypasses both local guards; server and
pull-request checks still enforce their rules.

Run the drift action after checking out the consuming repository, on either
forge:

```yaml
name: Git hooks
on:
  pull_request:
    types: [opened, reopened, synchronize]
permissions:
  contents: read
jobs:
  githooks:
    name: Canonical git hooks
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: HeroicLands/.github/actions/githooks@main
```

The action compares the checkout’s `.githooks/` with the `githooks/` tracked in
its own action repository, resolved through `github.action_path`. It reports
every missing, different or extra hook by path and fails without editing files.
No token or toolchain installation is needed. Updating means copying the
canonical files again; local exceptions belong in Git configuration.

Run the shell integration tests and the shared grammar tests with:

```sh
npm ci --prefix ci
sh ci/githooks.test.sh
node --test ci/githooks.test.mjs
```

## `actions/github-publish-only`

GitHub is a push mirror, and its workflows only publish. A GitHub workflow
publishes to npm with provenance, creates a GitHub Release or publishes a
deploy. Tests, lints and checks run on Gitea. The `github-publish-only` action
fails a pull request whose GitHub workflows do anything else.

The action is an allowlist, not a list of bad patterns. Each repository keeps
its allowlist in `.gitea/github-publish-only.json`:

```json
{
  "workflows": {
    "release.yml": {
      "jobs": ["publish"],
      "triggers": { "push": { "tags": ["v*"] } }
    }
  },
  "uses": ["actions/checkout", "actions/setup-node"],
  "npmRunScripts": [],
  "commands": ["npm ci", "npm publish --provenance"]
}
```

- `workflows` names every file under `.github/workflows/`. Each entry gives the
  file's exact job ids and its exact `on:` triggers.
- `uses` names the actions a step or a job may call, without the ref. Every
  ref is a full commit SHA.
- `npmRunScripts` names the scripts `npm run` may run.
- `commands` lists every command line a `run:` block may hold. A line is
  compared exactly as the shell sees it: continuation lines are joined, and
  blank and comment lines are dropped.

A workflow file, job, trigger, action, npm script or command line the
allowlist does not name is a finding. A repository with no allowlist file
allows no GitHub workflow, so it passes while `.github/workflows/` is empty.

Some rules hold whatever the allowlist says, and an allowlist that breaks one
is itself a finding:

- A workflow runs only on a push of tags or by hand (`workflow_dispatch`).
  No `pull_request` trigger, and no push to a branch.
- No job id, job name, npm script or command line names a test, lint, check,
  type check or coverage tool, or runs `npx`.
- Every `npm publish` carries `--provenance`.
- A job has no `strategy`, `services` or `container`, and a step's shell is
  bash or sh.

The action runs in a repository's **No AI attribution** job, which every
repository requires, so a finding blocks the merge:

```yaml
jobs:
  no-attribution:
    name: No AI attribution
    runs-on: light
    steps:
      - uses: actions/checkout@v4
      - uses: HeroicLands/.github/actions/no-attribution@main
        with:
          token: ${{ github.token }}
      - uses: HeroicLands/.github/actions/github-publish-only@main
```

The inputs `allowlist` and `workflows` name other paths. Run the tests with:

```sh
npm ci --ignore-scripts --prefix actions/github-publish-only
node --test actions/github-publish-only/github-publish-only.test.mjs
```

## `.gitea/workflows/deploy-package-site.yml`

Its job runs only on Gitea, and only for a repository whose variable
`HL_DEPLOY_ENABLED` is `true`.

Builds a package's website and publishes it at
`https://www.heroiclands.org/<package>/`. The first reusable workflow here, so
it sets the convention: reusable **workflows** live in `.gitea/workflows/` and
are called with `uses:`; composite **actions** live in `actions/` and are used
as a step.

```yaml
# .gitea/workflows/deploy-site.yml — in the package repository
name: Deploy the site

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

jobs:
  deploy:
    uses: HeroicLands/.github/.gitea/workflows/deploy-package-site.yml@main
    with:
      project: sohl-thalorna
    secrets:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      PACKAGE_BUILD_GITHUB_API_TOKEN: ${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}
```

| Input | Default | |
| --- | --- | --- |
| `project` | — | the Cloudflare Pages project hosting this package |
| `build-script` | `build:site` | the npm script that builds the site |
| `site-dir` | `build/site` | the directory uploaded — the deployment root |
| `config` | `package-build.config.yaml` | read for `contentPackage` |
| `node-version` | `CI_NODE_VERSION`, or `24` when unset | explicit caller overrides take precedence |
| `domain-suffix` | `pkg.heroiclands.org` | the namespace the router derives an origin in |
| `allow-unpublished` | `false` | build and verify without credentials instead of failing |

Secrets are **named, never `secrets: inherit`** — see [Secrets](#secrets)
below.

### The build contract: one named npm script

The workflow runs `npm run build:site` and takes whatever tree it leaves
behind. **It does not know the steps**, and this is the load-bearing decision:
a content package's script is `package-build deps fetch && package-build site build`, sohl's is
`docs:prepare && docs:html && build:kb && site:assemble`, and a package added a
year from now will differ again. Teaching this workflow any of those shapes
would mean editing *this* repository every time a package changed how it
builds — the coupling the shared workflow exists to remove.

What the workflow requires of the script is only its **output**: the site under
`<site-dir>/<package>/`, which is where `package-build site build` writes
`build/site/<package>`, with `<site-dir>` uploaded whole. The deployed tree
then carries its own prefix physically, so the router proxies `/<package>/…`
straight through without rewriting the path and the deployment behaves
identically at the project's own address
([heroiclands-site#25](https://github.com/HeroicLands/heroiclands-site/issues/25)).
A build that publishes anywhere else 404s at every address this deploy serves —
and only once the route is live.

The checkout is unshallow (`fetch-depth: 0`, so tags come with it). That is what lets a package's
build resolve and check out **another ref of its own repository** — sohl
documents its newest release tag, not `main` — with nothing here knowing that
any package does so.

### The completeness check

A Cloudflare Pages deploy **replaces the whole tree**, so a build that silently
emits nothing takes the live site down and reports success. Nothing is uploaded
until the tree has been proven. Every run checks the same files.

| File | Check |
| --- | --- |
| `<pkg>/index.html` | non-empty, `<main>` not empty |
| `<pkg>/404.html` | non-empty |
| `<site-dir>/_headers` | non-empty |

The landing is reachable at `/<pkg>/` because the build writes it under
`<site-dir>/<pkg>/`. The deploy does not count pages and no input states a page
floor or ceiling.

**The landing is `<pkg>/index.html`.** A build that emitted no homepage can still
leave an `index.html` of chrome around an empty `<main>`, which is non-empty. The
check refuses an empty `<main>` rather than replacing the live site with a blank
page ([#21](https://github.com/HeroicLands/.github/issues/21)).

**The fan-content boundary is the package's content tree.** `kethira` and
`harnadventures` publish one page because publishing their content would breach
the fan-content licences they ship under (Keléstia's Fan Material Guidelines;
Lythia's terms). `package-build` decides what a package publishes from its
authored content tree, so no workflow input can widen it.

The two fixed checks are not optional extras. `404.html` is what makes Pages
answer an unmatched path with a real 404 instead of a 200 carrying the home
page, which reads as success to every link checker there is. `_headers` marks
every address the deployment answers on that is not the canonical one `noindex`,
and Pages reads it **only at the deployment root** — which is why it is checked
there rather than in the package subtree.

**The workflow writes `_headers` for you if the build does not.** It is
identical for every package — `:project`, `:version` and `:package` are
Cloudflare's own placeholders, so not even the package name appears in it — and
the reason it exists is generic too, so each package copying the same rules only
spread the payload and lost the reasoning with it. The default is written after
the build and before the check; a package that emits its own keeps it byte for
byte, and an **empty** `_headers` is still the package's file and still fails the
check.

There are **three** rules, one per family of address a deployment answers on
besides its canonical path: `<project>.pages.dev`, one
`<deployment>.<project>.pages.dev` per deployment, and the
`<package>.<domain-suffix>` custom domain this workflow gives the project. The
third was missing until HeroicLands/.github#9 — every live package answered 200
with no `X-Robots-Tag` at its `pkg.heroiclands.org` address, which is the newest
of the three and the only one a reader is plausibly handed.

The rules are deliberately scoped to those hostnames rather than applied
globally: under its own domain a copy of the repository stays indexable, and
only the host-assigned addresses do not. A placeholder matches **one label** —
inside a host the delimiter is the dot — so `:package.pkg.heroiclands.org` needs
four labels and a literal `pkg`, and `www.heroiclands.org` cannot match it. That
holds only while `domain-suffix` names a dedicated namespace and not the domain
the canonical site itself is served from.

`heroiclands-site`'s router strips `X-Robots-Tag` when it proxies, because the
hosting cannot tell its request from a reader's, so the header reaches the
canonical address and is removed there. **The third rule is the one that depends
on that strip**, since the custom domain is the origin the router fetches; the
first two never reach it. The strip is asserted in the router's own suite, which
gates every pull request there (heroiclands-site#30), and it was live end to end
until heroiclands-site#26 moved the origin off `*.pages.dev`.

### The hosting project and the custom domain

Both are created if missing, idempotently, before the upload — checked first, so
a genuine error (a bad token, a revoked scope) still fails the run rather than
hiding inside a tolerated create.

A Pages project is **account** state, not repository state, so without creating
it a clone of a package repository plus a scoped token still could not publish.
The custom domain is `<package>.<domain-suffix>`, e.g.
`kethira.pkg.heroiclands.org`: the router derives a package's origin from that
prefix alone and holds no list of packages, so adding a package is no edit to
`heroiclands-site` — but only if the hostname exists.

**Registering the domain does not create its DNS record.**
`POST …/pages/projects/{project}/domains` attaches a hostname and answers
`success: true` for the half it did; the dashboard hides the difference, because
**Activate domain** does both. A separate step therefore creates
`CNAME <package>.pkg → <project>.pages.dev`, **proxied**, since the router
fetches these hostnames as origins.

Two things about that step are load-bearing and should survive any tidying:

- **It stays separate from the domain step.** That step returns early when the
  hostname is already registered — exactly the state this bug leaves behind — so
  folding the record creation into it would skip every package that already has
  the problem.
- **A record that already exists pointing elsewhere is a warning, not an
  overwrite.** The step creates what is missing; it does not replace deliberate
  state.

The zone is resolved by name from `domain-suffix` rather than hardcoded, walking
the suffix a label at a time (`pkg.heroiclands.org` → zone `heroiclands.org`),
so a consumer publishing under another suffix still works.

### Secrets

**The API token needs two permissions, both of them:**

| Permission | What it is for |
| --- | --- |
| Account → Cloudflare Pages → Edit | the hosting project, the custom domain, the upload |
| Zone → DNS → Edit (on the zone behind `domain-suffix`) | the CNAME that makes the domain resolve |

The second is not optional and not only for a new package. A token carrying
Pages access alone runs every step green, registers the hostname, and publishes
an address that does not resolve — which is precisely what happened four times
on 2026-08-29. A DNS call that fails, including on a permissions error, now
fails the run and names the missing permission.

Passed **by name**, never `secrets: inherit`. Inheriting hands a workflow in
another repository every secret the caller holds — npm publish tokens, Foundry
credentials, release tokens — for a job that needs two of them. Naming them also
documents the requirement at the call site and fails when one is missing rather
than three steps later.

The two Cloudflare secrets are declared optional, so a repository still being set up can call this for
the build-and-check half. It has to **say so** with `allow-unpublished: true`;
otherwise missing credentials fail the run. Skipping the upload quietly would
make this a deploy workflow that reports success without deploying, which is the
same failure the completeness check exists to catch.

The optional `PACKAGE_BUILD_GITHUB_API_TOKEN` is a read-only GitHub token. It
raises GitHub's API rate limit from 60 to 5,000 requests an hour for the
`package-build deps fetch` that the build script runs. Only the build step
receives it. A caller that omits it builds at the lower limit.

### The six callers

One shape, parameterised by the Pages project.

```yaml
# sohl-thalorna/.gitea/workflows/deploy-site.yml — what all six look like
name: Deploy the site
on:
  push: { branches: [main] }
  workflow_dispatch:
permissions: { contents: read }
jobs:
  deploy:
    uses: HeroicLands/.github/.gitea/workflows/deploy-package-site.yml@main
    with: { project: sohl-thalorna }
    secrets:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      PACKAGE_BUILD_GITHUB_API_TOKEN: ${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}
```

| repository | `project` |
| --- | --- |
| `Song-of-Heroic-Lands-FoundryVTT` | `sohl-site` |
| `sohl-thalorna` | `sohl-thalorna` |
| `HarnMaster-3-FoundryVTT` | `hm3-site` |
| `hl-harn` | `hl-harn` |

`sohl` is the one exception: its workflow is `deploy-sohl.yml` and it also runs
on a new release, because half of what it publishes — the API documentation —
tracks the newest release tag rather than `main`.

The floors are each package's own, taken from a real build with room to spare:
`sohl`'s knowledgebase compiles ~1,500 pages and `thalorna`'s content tree
~2,500. Raise a floor when a package grows; never raise one to make a red run
green.

Everything else — the package name, the publishing mode, the origin hostname,
the guard, the runner — is derived or shared. **Adding the
seventh package is a `project:` name and, if it publishes content, a floor.**

### Adding a package

1. Set `contentPackage` in `package-build.config.yaml`.
2. Give the repository a `build:site` script that writes
   `build/site/<package>/` (`package-build site build`) with a `404.html` in it.
   `build/site/_headers` is written for you unless the build produces one.
3. Add the four secrets-and-`project` lines above, with a
   `CLOUDFLARE_API_TOKEN` carrying **both** permissions in the table above.
4. Push. The hosting project, the custom domain and its DNS record are created
   on the first run; the router already knows how to reach them.

### Workflow, action, or package

A composite action is a step; a reusable workflow is a whole job — a runner, a
checkout, a toolchain, a `concurrency` group, an environment. An action can
declare none of those, so when the thing being copied is a **job**, `uses:` at
the job level is what moves it; when it is a **step**, it is an action.

When it is neither — CI code that runs on a push, talks to the GitHub API and
wants nothing but a token — it is still an action rather than an npm package.
Minting a package to hold a few hundred lines of `fetch` calls would add a
release pipeline to maintain, and neither build toolchain is the right home for
repository governance.

`@main` is deliberate throughout: these are org-internal and every caller wants
the current one. A caller that needs to pin can reference a SHA.

## `.gitea/workflows/release-foundry-package.yml`

Its jobs run only on Gitea, and only for a repository whose variable
`HL_RELEASE_ENABLED` is `true`.

Versions a Foundry package with changesets and cuts the GitHub Release that
Foundry installs from.

```yaml
# .gitea/workflows/release.yml — in the package repository
name: Version and Release

on:
  push:
    branches: [main]
  # Manual recovery: re-runs the decision for a version that is merged and
  # versioned but never got its release. An existing tag is skipped rather
  # than duplicated, so running this is safe.
  workflow_dispatch:

permissions:
  contents: read

jobs:
  release:
    uses: HeroicLands/.github/.gitea/workflows/release-foundry-package.yml@main
    with:
      package-kind: module
```

| Input | Default | |
| --- | --- | --- |
| `package-kind` | — | `system` or `module`; selects `build/dist/<kind>.zip` and `.json` |
| `build-script` | `build:noci` | the npm script that builds and verifies the tree |
| `website-images` | `false` | build and attach the website image ZIP and checksum in a separate job; requires package-build 25.13.36 or later, with `release --no-website-images` and `website-images --check-environment` |
| `post-release-script` | `""` | an npm script run after the Release, same job, built tree intact |
| `github-release-mode` | `mirrored` | how the tag reaches GitHub: `mirrored` waits for the push mirror; `snapshot` waits for the repository's `github-snapshot.yml` run (see [GitHub snapshots](docs/github-snapshot.md)) |
| `node-version` | `CI_NODE_VERSION`, or `24` when unset | explicit caller overrides take precedence |

`permissions` are declared by the **caller**, not here. A reusable workflow
cannot grant itself more than the caller holds, and one caller — `sohl` —
needs two more (`id-token: write`, `actions: write`) for what its
`post-release-script` does. Declaring a fixed block here would have capped
every caller at the narrowest set.

### The release token: a token whose events run checks

Gitea starts no workflow for an event the job token causes. The Version Packages
pull request is opened and regenerated with `RELEASE_BOT_TOKEN`, a real user's
token, so each push starts the repository's checks like any other pull request.

### The two contracts: two named npm scripts

The workflow runs `npm run <build-script>` and `npm run build:pack-release`.
The release contains non-empty `build/dist/<package-kind>.zip` and
`build/dist/<package-kind>.json` files. When the manifest advertises a content
index, that index is also required. If its `<index filename>.sha256` sibling is
present, it contains the lowercase SHA-256, two spaces, the index filename and
a newline. The workflow verifies the checksum against the index and uploads
the pair unchanged. An index with a checksum uses a filename containing
only letters, digits, periods, underscores and hyphens. Other checksum files
are not selected by this step.
The workflow publishes assets to GitHub Releases. Verified remote downloads
use the digest GitHub supplies for each release asset; they do not require a
separate checksum file.

Generated Info manuals (`*.info`) and their `dir`
index in `build/dist` are optional sibling release assets. Texinfo sources and
conversion reports are not release assets. The Foundry ZIP contains the package,
not these manual files. The release job runs on the `ubuntu-latest` host runner,
which supplies GNU Texinfo 7 or later, including `makeinfo` and `install-info`,
for packages that declare manuals. Packages without manuals need no Info files.
The asset guard requires each declared manual and its `dir` index to exist and
be non-empty. A package declaring manuals needs a package-build version that
supports `docs info --list`. Manual release asset names use letters, digits,
periods, underscores, plus signs and hyphens.

`build:pack-release` is fixed rather than an input because all six callers
spell it the same way. An input for an axis nothing varies on is not
flexibility; it is a knob that invites divergence, which is the disease being
treated.

`build-script` **must not begin with its own `npm ci`** — dependencies are
already installed by the time it runs. That is why the default is `build:noci`
and not `build`: in all six repositories `build` is literally
`npm ci && npm run build:noci`, so passing it installs twice.

**Every caller takes the default**, so nothing varies on this axis either. It
stays an input where `build:pack-release` did not, because it is the same
named-script seam `deploy-package-site.yml` makes with `build:site` — the
contract is "one npm script, contents unknown here", and a package whose script
is named differently should be able to call this without editing it. An input
that every caller leaves alone is a seam; the one to avoid is an input that
invites callers to differ where they currently agree.

### The standing rule: check every output name against the action

**Every `steps.<id>.outputs.*` reference must match the `action.yml` of the
action it reads.** This is the defect the whole
workflow exists to end, and it is worth stating as a rule because nothing
catches it:

An output name that does not exist resolves to the **empty string**. No error,
no warning, and `actionlint` is clean — a workflow cannot know an action's
output names without resolving the action. So
`if: steps.changesets.outputs.hasChangesets == 'false'` becomes `'' == 'false'`,
always false; the gated step is skipped forever and the job reports **green**
while releasing nothing.

`actions/version-pr` declares `has-changesets` and `pr-number`;
`actions/release-tag` declares `version`, `tag`, `commit` and `pushed`.
Kebab-case names need bracket notation — `outputs['has-changesets']` — because
a hyphen inside a property name parses as subtraction. `ci/workflows.test.mjs`
checks every output a workflow reads against the action's `action.yml`.

### The already-released guard fails closed

Release happens only when **both** hold: no changesets remain (a bump just
landed) and this version is not already tagged (an ordinary push, a re-run or a
hand-cut tag must not re-release).

The second half branches on `git ls-remote`'s **exit code**, not on truthiness
([#13](https://github.com/HeroicLands/.github/issues/13)):

| exit | meaning | what happens |
| --- | --- | --- |
| 0 | the tag exists | skip — nothing to release |
| 2 | no matching ref | release |
| 128 | the remote could not be reached | **fail the job** |

The obvious `if git ls-remote …; then skip; else release; fi` conflates 2 and
128, so a transient network or auth failure reads as *this version is untagged*
and the workflow proceeds to release a version that may already have one. Every
other guard in the file fails closed; that one failed **open**, and did the
irreversible thing on failure. stderr is deliberately not redirected — on 128 it
carries the only explanation.

A second guard covers the other silent direction: the two assets are checked
non-empty **before** the Release is created. A Release is published the instant
it exists and is what every installed copy updates from, so a pack script that
failed quietly would otherwise produce a tag, a Release, and nothing to install.

### Patch releases are prereleases

**A version `X.Y.Z` with `Z` non-zero publishes as a GitHub prerelease; `X.Y.0`
publishes as a normal release and takes "Latest".** No exceptions, no
per-package opt-in — it is org-wide, and it applies to future releases only.
Published releases are history and are never relabelled.

The digits carry a release **channel** here, not a severity:

| bump | channel |
| --- | --- |
| `major` / `minor` | goes to users — a real release |
| `patch` | beta only, never meant to be consumed |

`0.9.1`, `0.9.2`, … accumulate toward the next user release, which one `minor`
then cuts as `0.10.0`.

The channel lives in the digits rather than in a semver prerelease component
because Foundry has to sort these. Foundry's own versions are `<major>.<build>`
and its `isNewerVersion` is a naive dot-split with a string fallback — it has no
notion of `-beta.0`, so `0.9.0-beta.0` would sort wrongly against `0.9.0`. A
numeric-only scheme sorts correctly; what it cannot do on its own is *say* which
channel a version is on. The GitHub label is what says that to a human.

The decision is keyed on the `version` the `decide` step already reads from
`package.json`, not on the tag string — the tag is that same value with a `v`
glued on, and re-parsing it would make the rule depend on the tag spelling.

`prerelease` and `make_latest` are set **together and always explicitly**, both
taken from the `actions/github-release` inputs. Both defaults are wrong for this family: the action
defaults `prerelease` to false and GitHub defaults `make_latest` to true, so an
unlabelled patch would be published as the current release *and* would take the
Latest badge off the last real one. Labelling the prerelease while leaving
Latest to the default fixes only half of it — a prerelease that still claims
Latest defeats the point.

| version | `prerelease` | `make_latest` | published as |
| --- | --- | --- | --- |
| `0.9.0` | `false` | `true` | release, Latest |
| `0.9.1` | `true` | `false` | prerelease |
| `0.10.0` | `false` | `true` | release, Latest |
| `1.0.0` | `false` | `true` | release, Latest |
| `0.0.1` | `true` | `false` | prerelease |
| `0.5.3` | `true` | `false` | prerelease |
| `1.2.3.4`, `1.0.0-beta.1`, `0.9`, `01.2.3`, `v0.9.1`, … | — | — | **the run fails** |

The parse is strict — exactly three dot-separated numeric components, no leading
zeros — and it **fails closed**, like every other guard in the file. A version
this rule cannot classify stops the run rather than falling through to
"release", because "release" is the outcome with consequences: it is published
the instant it exists, it takes the Latest badge, and every installed copy
updates from it. An unclassifiable shape must not be resolved by guessing the
irreversible answer. It also catches the specific mistake this scheme invites —
a `1.0.0-beta.1` written by someone reaching for changesets' prerelease mode,
which is exactly the spelling Foundry mis-sorts.

**Blast radius.** Packages that already shipped patch releases as ordinary
releases — `sohl-kethira-basic` (v0.5.1, v0.5.2, v0.5.3) and `harn-adventures`
(v0.0.1) — will publish their **next** patch release as a prerelease. That is
the intended consequence of an org-wide rule, not a regression, and nothing
already published changes.

### What each of the six passes

Five callers are one line. Only `sohl` is not, and the difference is what it
does *after* the release, not how it builds.

| repository | `package-kind` | also passes |
| --- | --- | --- |
| `hl-harn` | `module` | — |
| `sohl-thalorna` | `module` | — |
| `HarnMaster-3-FoundryVTT` | `system` | — |
| `Song-of-Heroic-Lands-FoundryVTT` | `system` | `post-release-script: release:post` |

```yaml
# the five: permissions, then one line
permissions:
  contents: read
jobs:
  release:
    uses: HeroicLands/.github/.gitea/workflows/release-foundry-package.yml@main
    with: { package-kind: module }
```

`sohl` grants two permissions more — `id-token: write` for npm Trusted
Publishing and `actions: write` to dispatch its site deploy — and its
`release:post` script does the two things no other package does: republish
`/sohl/` from the new tag, and publish `@heroiclands/sohl-types`. Nothing here
knows what that script contains, which is the point; it runs **after** the
Release, so a package's own follow-on work can never be why the Release was not
cut.

### What is not here: the npm packages

`package-build` and `content-language-server` publish to npm, not to a GitHub
Release that Foundry installs from, so they are not callers of this workflow.
They version and tag on Gitea through
[`release-npm-package.yml`](#releasing-an-npm-package-from-gitea), and publish
from their own `.github/workflows/release.yml`, the only workflow GitHub runs,
when the push mirror delivers the tag.

### Verifying a caller

Parse it; don't read it. The check that matters is that the job delegates and
carries no steps of its own — a half-migrated file looks right at a glance.

```bash
git show origin/main:.gitea/workflows/release.yml | yq '.jobs[] | has("steps")'   # must be false
```

Two runs prove a release path, not one, because "green while doing nothing" is
the shape being guarded against: the release cuts a tag and a Release with both
assets, **and** the next ordinary push runs green cutting nothing.

**A gate that only runs at release time is not a gate.** Migrating the six found
that three of them had a red `build:noci` no CI job executed — the release
workflow was the only thing that ran it, so a release was the first place anyone
would have found out, and two of the six had never cut one. Before pointing new
automation at a repository's build, run it.

## `.gitea/workflows/`: the reusable workflows on Gitea

Gitea reads `.gitea/workflows/`, where every reusable workflow lives. Every
check runs on Gitea; the one workflow GitHub runs is a package's own
`release.yml`, which publishes a tag to npm.

A caller reaches the Gitea copies as
`HeroicLands/.github/.gitea/workflows/<file>@main`. Gitea resolves that path
against its own `HeroicLands/.github`, which lists `HeroicLands` under Settings →
Actions → Collaborative Owners; without that entry no repository can use its
workflows or actions. The shared actions are referenced in the bare form,
`HeroicLands/.github/actions/<name>@main`, which Gitea fetches from github.com.

| Workflow | Job | Gate | Secrets |
| --- | --- | --- | --- |
| `release-foundry-package.yml` | `release` | `github.server_url != 'https://github.com' && vars.HL_RELEASE_ENABLED == 'true'` | `RELEASE_BOT_TOKEN`, `GH_RELEASE_TOKEN`, optional `PACKAGE_BUILD_GITHUB_API_TOKEN` |
| `deploy-package-site.yml` | `deploy` | `github.server_url != 'https://github.com' && vars.HL_DEPLOY_ENABLED == 'true'` | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, optional `PACKAGE_BUILD_GITHUB_API_TOKEN` |
| `release-npm-package.yml` | `release` | `github.server_url != 'https://github.com' && vars.HL_RELEASE_ENABLED == 'true'` | `RELEASE_BOT_TOKEN` |
| `stamp-release-milestones.yml` | `stamp` | `github.server_url != 'https://github.com'` | `RELEASE_BOT_TOKEN` |
| `nightly-checks.yml` | `checks` | `github.server_url != 'https://github.com'` | optional `RELEASE_BOT_TOKEN`, optional `PACKAGE_BUILD_GITHUB_API_TOKEN` |
| `nightly-preview.yml` | `build`, `publish` | `github.server_url != 'https://github.com' && vars.HL_DEPLOY_ENABLED == 'true' && github.ref == 'refs/heads/main'` | `PREVIEW_SSH_PRIVATE_KEY`, optional `RELEASE_BOT_TOKEN`, optional `PACKAGE_BUILD_GITHUB_API_TOKEN` |
| `github-snapshot.yml` | `snapshot` | `github.server_url != 'https://github.com'` | `GH_PUSH_TOKEN`, `RELEASE_BOT_TOKEN` |
| `github-issue-sync.yml` | `sync` | `github.server_url != 'https://github.com'` | `RELEASE_BOT_TOKEN`, `GH_ISSUES_BOT_TOKEN`, optional `PACKAGE_BUILD_GITHUB_API_TOKEN` |

A called workflow reads the **caller's** repository variables, so a repository
turns releasing on by setting its own `HL_RELEASE_ENABLED` to `true` and
deploying on by setting `HL_DEPLOY_ENABLED` to `true`. A repository with neither
variable runs neither job. The secrets are organisation-level on Gitea and are
passed by name; `secrets: inherit` is never used.

Every job runs on `ubuntu-latest`, a host-mode runner that already carries Node,
`yq`, `jq` and `curl`, apart from the Foundry release's `book` job and the
nightly `checks` job, which run on the runner their caller names, the nightly
preview's `build` job, which runs on `nightly`, and the
GitHub issue sync's `sync` job, which runs on `light`. Nothing is installed into a system path.
The Foundry release's gate sits on its `decide` job; `book` and `release`
depend on it. The job token never starts other workflows, so every push and
pull request that has to
run checks is made with `RELEASE_BOT_TOKEN`.

### Releasing from Gitea

```yaml
# .gitea/workflows/release.yml — in the package repository
name: Version and Release

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

jobs:
  release:
    uses: HeroicLands/.github/.gitea/workflows/release-foundry-package.yml@main
    with:
      package-kind: module
    secrets:
      RELEASE_BOT_TOKEN: ${{ secrets.RELEASE_BOT_TOKEN }}
      GH_RELEASE_TOKEN: ${{ secrets.GH_RELEASE_TOKEN }}
      PACKAGE_BUILD_GITHUB_API_TOKEN: ${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}
```

The release sequence:

1. **Version Packages.** With changesets pending, `actions/version-pr` runs the
   repository's `changeset:version` script on `changeset-release/main` and
   force-pushes the result as one commit with `RELEASE_BOT_TOKEN`. It opens the
   pull request as `WIP:` with no scheduled merge, or updates the one already
   open. The owner reads the release and removes the prefix; once a pull
   request is ready, a later run schedules its squash merge for when the checks
   pass. Because the bot is a user of the forge, its push starts the
   repository's checks.
2. **Decide.** With none pending, the job reads the version from
   `package.json` and computes `v<version>` and its channel. A tag that exists
   elsewhere means nothing to release. A tag
   that already names the checked-out commit resumes the release, so a re-run
   after a failed upload finishes it. With `website-images: true`, a published
   release is complete only when it includes both website assets.
3. **Books.** When the release is real, a book runner is named and the package declares books
   (`package-build pdf --list-assets` lists at least one), a `book` job builds
   them on the runner named by the `book-runner` input and hands the PDFs to the
   release job as the `release-books` artifact. The input is empty by default,
   which leaves the books to the package's `build:pack-release` in the release
   job; a caller opts in with `book-runner: book`, the runner whose image
   carries Typst. The job runs
   `package-build pdf --out build/dist --book-version <version>` after
   `npm run build:deps`. Before the build, the job runs
   `package-build website-images --check-environment --check-network`, which
   checks that the runner's `python3`, `venv` module, pip and PyPI access work
   for drawn image recipes. The check needs package-build 25.13.36 or
   later. `book-script` names an npm script to run in its place
   when the books need more first. It is called with the same `--out` and
   `--book-version`, so it should end in `package-build pdf`. A package with no
   books, or a caller that names no runner, passes through the job without
   running a step.
4. **Build and package.** The same two npm scripts and the same asset guard.
   With `website-images: true`, a separate job without publication credentials
   runs `package-build website-images` and hands its output to the release job.
   The job first runs the same recipe environment check as the book job.
   The website job receives only the read-only GitHub API token. The package's
   `build:deps` script must prepare any interpreter needed by its image recipes.
   The package's `build:pack-release` script must pass `--no-website-images`
   through to a package-build version that supports it. The release requires
   non-empty `<contentPackage>-website-<version>.zip` and
   `<contentPackage>-website-<version>.zip.sha256` files. It verifies the
   filename-bound checksum and fails before publication if either file is
   missing, empty or invalid. Both files are attached to the release.
   When the books were built by the `book` job, packaging runs with
   `--no-pdf` and the PDFs are downloaded into `build/dist` before the guard.
   Generated Info manuals and their `dir` index are included as sibling assets.
5. **Tag.** The job pushes `v<version>` to the forge with the bot's token. A
   resumed run skips this step.
6. **GitHub Release.** `actions/github-release` waits for the tag to reach
   GitHub. With `github-release-mode: mirrored`, the default, the push mirror
   delivers it at the same commit. With `snapshot`, the repository's
   `github-snapshot.yml` run, started by the same tag push, pushes a snapshot
   commit with the same tree; the step waits up to 30 minutes for it. The
   action then creates the release as a draft,
   uploads and checks every asset, and publishes it with `prerelease` and
   `make-latest` set explicitly. `GH_RELEASE_TOKEN` is a GitHub token with
   Contents read and write; the job writes no git ref on GitHub.
7. **Milestone.** `actions/stamp-release-milestone` gives the release's pull
   requests, and the closed issues they close, the milestone `v<version>`,
   with `RELEASE_BOT_TOKEN`. Its errors are warnings and never fail the release;
   see [Release milestones](#actionsstamp-release-milestone).
8. **Post-release.** The optional `post-release-script` runs with `GITEA_TOKEN`
   (the job token) and `RELEASE_TAG` in its environment.

| Secret | |
| --- | --- |
| `RELEASE_BOT_TOKEN` | the release bot's personal access token on Gitea, with write access to the repository and the `write:repository` and `write:issue` scopes |
| `GH_RELEASE_TOKEN` | a GitHub fine-grained personal access token with Contents read and write on the releasing repositories |
| `PACKAGE_BUILD_GITHUB_API_TOKEN` | optional: a read-only GitHub token that raises GitHub's API rate limit from 60 to 5,000 requests an hour for `package-build deps fetch`. Only the build steps receive it, and package-build sends it only to `https://api.github.com`. A caller adds `PACKAGE_BUILD_GITHUB_API_TOKEN: ${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}` under `secrets:` |

### Releasing an npm package from Gitea

```yaml
# .gitea/workflows/release.yml — in the package repository
name: Version and Tag

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

jobs:
  release:
    uses: HeroicLands/.github/.gitea/workflows/release-npm-package.yml@main
    secrets:
      RELEASE_BOT_TOKEN: ${{ secrets.RELEASE_BOT_TOKEN }}
```

This workflow versions and tags. It never publishes: npm trusted publishing
needs an OIDC identity that Gitea cannot mint. Publishing happens on GitHub, in
the package's own `.github/workflows/release.yml`, the file npm's trusted
publisher is bound to.

1. **Version Packages.** With changesets pending, `actions/version-pr` opens or
   updates the pull request, exactly as for a Foundry package.
2. **Tag.** With none pending, `actions/release-tag` pushes `v<version>` at the
   commit that set the version, using `RELEASE_BOT_TOKEN`. A tag that already
   exists is left where it is, so an ordinary push to `main` does nothing.
3. **Milestone.** When this run pushed the tag,
   `actions/stamp-release-milestone` gives the release's pull requests, and the
   closed issues they close, the milestone `v<version>`. Its errors are
   warnings and never fail the run.
4. **Mirror.** The push mirror carries the tag to GitHub within seconds.
5. **Publish, on GitHub.** The package's `release.yml` runs on that tag push.
   It refuses a tag whose commit is not on `main` or whose name is not
   `v<version>` of the tagged `package.json`, skips the publish when npm
   already has the version, and otherwise runs the tests and
   `npm publish --provenance` through trusted publishing. It then creates the
   GitHub Release from the version's CHANGELOG section, unless one exists.

| Input | Default | |
| --- | --- | --- |
| `node-version` | `CI_NODE_VERSION`, or `24` when unset | optional Node-major override for versioning |

| Output | |
| --- | --- |
| `tagged` | `true` when this run pushed the tag, `false` otherwise |
| `version` | the version in `package.json`, set when no changesets were pending |
| `tag` | `v<version>`, set when no changesets were pending |

### Deploying from Gitea

```yaml
# .gitea/workflows/deploy-site.yml — in the package repository
name: Deploy site

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

jobs:
  deploy:
    uses: HeroicLands/.github/.gitea/workflows/deploy-package-site.yml@main
    with:
      project: <pages-project>
    secrets:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      PACKAGE_BUILD_GITHUB_API_TOKEN: ${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}
```

The inputs, the build contract, the `_headers` default, the completeness check
and the hosting steps are those of the GitHub copy above. The Gitea copy adds a
step that fails with the list of missing tools when `yq`, `jq` or `curl` is
absent from the runner, and gives the build step no forge token.

### Nightly checks

`nightly-checks.yml` runs a repository's slow checks once a night on the
`nightly` runner label, through `actions/nightly-checks`. It retries a failing
check once. `actions/nightly-report` then files one issue for each check that
still fails, comments on that issue while the check keeps failing, and closes
it when the check passes. A check with `"kind": "report"` never fails the job:
the lines its command prints that start with `warning:` go into one standing
issue, `Nightly reference report`, which each night updates with the new and
resolved findings. A pull request with the `ci/slow` label runs the same
checks and reports in its job summary alone.
[Nightly checks](docs/nightly-checks.md) shows the caller, the schedule, the
inputs, the issue format and the report checks.

### Nightly site previews

`nightly-preview.yml` builds a package's site from `main` on the `nightly`
runner label and publishes it to the internal preview host at
`https://www.preview.pupluppy.internal/<package>/`. With `cdn-set`, the same
build writes the website pictures, and the publish replaces the package's tree
at `https://cdn.preview.pupluppy.internal/<package>/` too. A package repository
calls it on a nightly schedule and by hand. A failed build files an issue
through `actions/nightly-report` and publishes and deletes nothing.
[Nightly site previews](docs/nightly-preview.md) shows the caller and the
schedule.

### GitHub snapshots

`github-snapshot.yml` publishes a repository to GitHub as snapshot commits, one
for each release, through `actions/github-snapshot`. A snapshot commit has the
release tag's tree, the previous snapshot as its parent and the message
`Release v<version>`. A repository without releases gets a daily snapshot of
`main` with the message `Snapshot <YYYY-MM-DD>`, made only when the tree
changed. GitHub's `main` and the tag move together in one push.
[GitHub snapshots](docs/github-snapshot.md) shows the callers, the backfill and
the steps that turn it on for a repository.

### GitHub issue sync

`github-issue-sync.yml` runs hourly in each content repository. Through
`actions/github-issue-sync` it copies the repository's GitHub issues and their
comments into its forge repository, exactly as written. Through
`actions/github-issue-close` it closes a GitHub issue when its forge twin
closes, with a reason and no comment. The second action is the only code that
writes to GitHub, and it only closes issues. [GitHub issue sync](docs/github-issue-sync.md) shows the caller,
the secrets, and what the job does and never does.

### Pull-request checks

`changesets.yml` and `no-attribution.yml` run the local action against the pull
request.

### Workflow tests

`ci/workflows.test.mjs` parses each reusable workflow and fails when a
safety-relevant element changes: the `run:` body of the build and pack steps,
the completeness check, the `_headers` default, the
already-released guard and the version and tag computation, the release asset
list, and the declared secrets. It also asserts that every job carries its
`HL_*_ENABLED` gate or depends on the job that does, that the workflows hold no
GitHub-only release machinery, and that no expression builds a link from
`github.server_url`, which on Gitea is the runner's internal address.

Every step output a workflow reads from a shared action is checked against that
action's `action.yml`, and a kebab-case name must use bracket notation.
`release-npm-package.yml` is held to its gate, to its shared actions in order,
to `RELEASE_BOT_TOKEN` as its only secret, and to never publishing: no
`npm publish`, `deploy:npm`, `changeset publish`, `id-token`, npm token or
`registry-url`.

The milestone stamping is held in place in both release workflows. In
`release-foundry-package.yml` the stamp step comes straight after `Create GitHub
Release`, runs on the same release decision, comes before `Post-release`, which
stays the last step, and passes the bot token and the decided tag. In
`release-npm-package.yml` it is the last step and runs only when the run pushed
the tag, with the bot token and that tag. In both it carries
`continue-on-error` and a `timeout-minutes` of 10.
`stamp-release-milestones.yml` is held to being only called, on Gitea, with
`RELEASE_BOT_TOKEN` as its one declared and used secret; to `dry-run` defaulting
to true and `backfill` to false; and to checking out the whole history with the
bot token and passing every input to the action.

`ci/nightly-checks.test.mjs` holds `nightly-checks.yml` to its inputs and their
defaults, to its two secrets passed by name and each handed to one step, to
actions pinned by SHA, to the runner label its caller chooses, to read-only
permissions, and to a report that runs whatever the checks did. It also holds
the documented caller to its three triggers and the `ci/slow` label, and the
documented report-check caller to a report check and an assignee.

`ci/github-issue-sync.test.mjs` holds `github-issue-sync.yml` to taking no
repository input, to its three secrets passed by name and each handed to one
step, to the GitHub write token on the close step alone, to pinned actions, to
read-only permissions and to one run at a time per repository. It also holds
the documented caller to its hourly schedule and its secrets.

```bash
npm ci --prefix ci
node --test actions/*/*.test.mjs ci/*.test.mjs
```

A pull request that touches `.gitea/workflows/`, `ci/` or `actions/` runs the
tests and every action's tests through `.gitea/workflows/workflow-parity.yml`.

## Renovate: dependency updates

Dependency updates come from Renovate on Gitea. Dependabot's branches live on
the GitHub mirror, which deletes every branch Gitea lacks, so only Renovate's
Gitea pull requests survive. GitHub's Dependabot security alerts stay on; they
write nothing.

`.gitea/workflows/renovate.yml` runs on the `lint` runner every Sunday at 02:00
Los Angeles time. Gitea evaluates cron in UTC, so the workflow fires at 09:00
and 10:00 UTC and its first step keeps whichever is 02:00 locally. It runs a
pinned Renovate release as the Gitea user `renovate` (organisation secret
`RENOVATE_TOKEN`), autodiscovering `HeroicLands/*`. Archived repositories and
forks are skipped. `RENOVATE_GITHUB_COM_TOKEN`, a read-only github.com token,
supplies release notes when it exists and is not needed otherwise. No
repository needs a Renovate file: `renovate/config.cjs` is the global
configuration and merges the shared preset `default.json`. A repository that
wants its own rules may add a `renovate.json` extending
`local>HeroicLands/.github`.

### What a run opens

| Pull request | Branch | Merged |
| --- | --- | --- |
| All patch updates | `renovate/patch` | Automatically, once checks pass |
| All minor updates, pins and digests | `renovate/minor` | By the owner |
| Lockfile maintenance | `renovate/lock-file-maintenance` | Automatically, once checks pass |
| Each major update | `renovate/<package>-<major>.x` | By the owner |

Commit subjects read `chore(deps): update patch dependencies`. Declared ranges
are kept: a version inside the range changes the lockfile only, and
`peerDependencies` widen. Pull requests carry no labels, at most two are opened per
repository in an hour so their checks do not all start together, and at most four are
open per repository.

### How a patch or lockfile pull request merges

Renovate asks Gitea to squash-merge the patch and lockfile pull requests when their checks
succeed. `main` still needs one approving review and Gitea cannot exempt a
user, so the last step of the run approves them as `heroiclands-bot`
(`RELEASE_BOT_TOKEN`) with `renovate/approve-dependency-prs.mjs`. That script lists
the open pull requests of every organisation repository and approves only an
open, non-draft pull request from `renovate` on the branch `renovate/patch` or
`renovate/lock-file-maintenance`,
unless the bot's approval already stands on its current head commit. A new push
dismisses the approval, and the next run approves again. Minor and major pull
requests are never approved by it. Both kinds it approves move dependencies only
within their declared ranges, and CI gates the merge.

### Running it by hand

Open Actions, choose Renovate and Run workflow. The inputs:

- `dry-run`: `full` (the default) logs what Renovate would do and changes
  nothing, `lookup` and `extract` stop earlier, `none` opens real pull requests
  and approves the patch ones.
- `repositories`: an autodiscover filter such as `HeroicLands/package-build`;
  empty means every repository.
- `ignore-schedule`: on by default, so a manual run is not held to the Sunday
  window.

Try a new configuration with `dry-run: full` and one repository, read the log,
then run with `none` against that repository before the Sunday run takes over.
`npx renovate-config-validator --strict default.json renovate/config.cjs`
checks both files.

### Pausing it

The job runs only while the repository variable `HL_RENOVATE_ENABLED` is
`true` on `HeroicLands/.github`. Set it to anything else, or disable the
workflow, and nothing runs. Pull requests already open stay open; close them or
pause the schedule with the variable before changing the preset.

### Changing the Renovate version

`RENOVATE_VERSION` in the workflow is an exact version. Raise it in a pull
request here and validate both files with the new version first.

## Broken-link issue form

The shared [broken-link form](.github/ISSUE_TEMPLATE/broken-link.yml) asks for
the missing page's address, the referring page when available, and optional
notes. GitHub offers this form as an organization default to repositories that
have no issue templates of their own. The plain issue form remains available.

A content repository with its own issue templates receives the form by copying
`.github/ISSUE_TEMPLATE/broken-link.yml` from this repository into the same path
in its own default branch. GitHub does not combine local issue templates with
organization defaults. When updating the shared form, copy it again into each
repository that maintains a local copy. If a repository has
`.github/ISSUE_TEMPLATE/config.yml`, set `blank_issues_enabled: true` there to
keep the plain issue form available; preserve its repository-specific contact
links.

[Broken-link form in local templates](docs/broken-link-form.md) lists the
repositories that need the copy and the two changes each one takes.

## `SECURITY.md`

The organisation's default security policy, inherited by every repository that
publishes none of its own. Four repositories had none at all —
`harn-adventures`, `heroiclands-site`, `package-build` and this one
([#14](https://github.com/HeroicLands/.github/issues/14)) — and `package-build`
is the one that mattered most: it executes during every consuming package's
build and is published to npm, which makes it the organisation's highest-value
supply-chain target and it had no policy, no chooser entry and no private
reporting.

**A repository publishing its own keeps it whole.** GitHub does not merge the
two — the local file wins outright — so a repository with genuinely different
scope publishes one, and a repository with nothing to add publishes nothing.
Six do today; the four above inherit this.

### What a default cannot do, and why the chooser is not one

A default file is rendered for many repositories, so **it can name none of
them**. This one says "this repository's Security tab" rather than linking an
address, and it carries no relative links — a relative link in a default file
resolves against *this* repository, not the one displaying it, so
`.github/ISSUE_REPORTING.md#7` would land here and 404 for every inheritor.

The same limit is why **`.github/ISSUE_TEMPLATE/config.yml` is deliberately not
defaulted**, even though GitHub supports it as one. Its private-reporting entry
is a `contact_link` holding a literal URL:

```yaml
- name: Report a security vulnerability (private)
  url: https://github.com/HeroicLands/<repo>/security/advisories/new
```

There is no templating, so a single default would send every repository's
reporter to whichever repository was hardcoded. **That is the exact bug that
opened #14** — `harn-ensemble`'s chooser pointed at `sohl-kethira-basic` — so
defaulting the chooser would institutionalise it rather than fix it. Six
repositories carry a correct self-referencing entry; the three without one want
their own, not a shared wrong one.

### The half that is not a file

Private vulnerability reporting is a **repository setting**, so no pull request
can turn it on and this file does not make the advisory form appear. Nine of the
ten eligible repositories have it off while six advertise it, which means a
reporter who follows the instruction finds no form and is left with giving up or
opening a public issue — the outcome the policy exists to prevent, since every
repository sets `blank_issues_enabled: false` and the chooser is the only entry
point.

It can be enabled from the API, one call per repository:

```bash
for r in thalorna hl-harn \
         HarnMaster-3-FoundryVTT \
         site package-build .github; do
  gh api --method PUT "repos/HeroicLands/$r/private-vulnerability-reporting"
done
```

`Song-of-Heroic-Lands-FoundryVTT` already has it on. Verify with
`gh api repos/HeroicLands/<repo>/private-vulnerability-reporting --jq .enabled`,
which must report `true` for all ten before #14 is done.

## `actions/labels`

Checks the HeroicLands organisation's issue labels against `labels.yml` at the
root of this repository, or syncs them to it. Organisation labels exist on Gitea
only; the action refuses to run on GitHub.

Every repository uses the same organisation labels and declares none of its own.
`labels.yml` is the one registry: the name, colour, description and exclusivity
of each label, in the groups `type/`, `resolution/`, `status/`, `flag/`, `area/`,
`source/` and `ci/`. A pull request that changes it runs `check`; `main` runs `sync`.

```yaml
# .gitea/workflows/labels.yml
name: Labels

on:
  pull_request:
    paths: ["labels.yml"]
  push:
    branches: [main]
    paths: ["labels.yml"]

jobs:
  labels:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ./actions/labels
        with:
          # A pull request reports what a sync would change and writes nothing;
          # main applies it. The consequence is reviewed before it happens.
          mode: ${{ github.event_name == 'push' && 'sync' || 'check' }}
          org: HeroicLands
          token: ${{ secrets.LABELS_TOKEN }}
```

| Input | Default | |
| --- | --- | --- |
| `mode` | `check` | `check` validates and reports; `sync` applies |
| `registry` | `labels.yml` | path to the registry |
| `org` | — | the organisation whose labels are compared; without it, `check` validates the file alone |
| `token` | — | a token that can write the organisation's labels; without one, `check` validates the file alone |

A registry entry is `name`, `color`, an optional `description` of at most 255
characters, and an optional `exclusive: true`, which makes the scope before the
`/` (`type/`, `resolution/`) take one label at a time.

**The registry is a closed set.** A label the file declares is created or
corrected; a label the organisation has and the file does not is **deleted**,
along with its presence on every issue carrying it. That is the point of a
registry rather than a starting point — labels otherwise accumulate from
templates, integrations and typos until the set means nothing — and it is why
`check` runs on the pull request that changes the file, so the deletion is
reviewed before it is applied.

Findings are reported as `file:line:column: severity: message`, the form every
C-family compiler and ESLint emit, so an error matcher resolves them without
being taught the layout.

Gitea addresses a label by its numeric id, read when the labels are listed, and
renames it with `name`. Colours are compared without a leading `#`. The lists
are read to the end whatever the page size, which Gitea caps at 50.

After a `sync`, the action reads the labels back and fails, naming each
difference, when any label still differs from the registry. Gitea answers a
delete with `204` even when it removed nothing, so the read-back is what proves
a sync took effect.

Run the action's regression tests with `node --test actions/labels/*.test.mjs`;
they run an organisation label store that behaves as Gitea does.

## `actions/todos`

Fails when a committed comment carries a `TODO`/`FIXME` marker.
It reads only the checked-out files, so it runs the same on GitHub and Gitea.

```yaml
# as a step in an existing workflow — it needs a checkout and nothing else
- uses: actions/checkout@v4
- uses: HeroicLands/.github/actions/todos@main
```

| Input | Default | |
| --- | --- | --- |
| `paths` | `src` | files and directories to scan, comma- or newline-separated |
| `extensions` | `.ts,.tsx,.js,.jsx,.mjs,.cjs` | which files to pick out of a scanned directory |
| `markers` | `TODO,FIXME` | the forbidden words, matched case-sensitively |

A directory is walked recursively, skipping `node_modules`; a path naming a
file is scanned as named, whatever its extension. A path that does not exist
fails, and so does a run that selected no files at all — a check that examined
nothing is not a passing check.

**Why a marker is forbidden at all.** It is a note to nobody. It duplicates the
issue that should carry the work and drifts out of sync with it, and in a
published doc comment it leaks onto the API site as documentation prose. File
or find an issue, record the code-site context there, and leave the code clean.

**Comment styles.** In `.py`, `.sh`, `.yml`, `.yaml`, `.toml` and `Makefile`
files a `#` opens a comment under that language's own rule, and `//`, `/*` and
`*` do not:

- Python and TOML: any `#` outside a string, so `x=1# note` has a comment.
- Shell: a `#` that starts a word, meaning it follows whitespace, `;`, `&`, `|`
  or `(` or begins the line. `$#`, `${#x}` and a quoted `#` are not comments.
- YAML: a `#` at the line start or after whitespace, so a URL fragment is not a
  comment.
- Makefile: any `#` not escaped by a backslash; a recipe line (one starting with
  a tab) follows the shell rule.

Every other file type uses `//`, `/*` and `*`, so a Markdown heading or a CSS
color is never a finding. Name `Makefile` in `extensions` to scan Makefiles.

Lexical context carries across lines in these languages, so literal content is
never a finding: Python and TOML multiline strings (`"""` and `'''`, with any
prefix), YAML block scalars (`|` and `>`) and multiline quoted scalars, and
shell multiline quotes and here-documents. Here-documents inside `$(( ))`
arithmetic and Makefile `define` bodies are not tracked.

**What it will not flag.** String and template-literal *contents* are blanked
before matching, and only the comment portion of a line is examined — so
`const label = "TODO"` is not a finding. One useful consequence: a markdown
code span is a backtick string to the blanker, so a doc comment can state the
rule (``the `TODO` marker``) without tripping it.

Findings are `file:line:column: severity: message`, and the column is the
marker's own rather than the start of the line, so an editor opens on the word.

The rule is universal, and only the file selection ever differed between
repositories — which is why those are inputs and nothing else is. Like the
label registry, this is repository hygiene rather than a build: it runs in CI,
it needs no build, and it wants nothing but a checkout. It takes no dependency
either, not even to format a finding: it is four fields joined by colons, and
acquiring a build toolchain to write one line would be the wrong trade.

## `actions/no-attribution`

Fails a pull request whose title, body, or commit messages credit an AI
assistant. The commit list is read from
`GITHUB_API_URL` and followed to its last page whatever page size the forge
applies (Gitea caps it at 50).

```yaml
# .gitea/workflows/no-attribution.yml
name: No Attribution

on:
  pull_request:
    types: [opened, edited, reopened, synchronize]

permissions:
  contents: read
  pull-requests: read

jobs:
  no-attribution:
    name: No AI attribution
    runs-on: ubuntu-latest
    steps:
      # Needs no checkout: the subjects are the pull request, not the tree.
      - uses: HeroicLands/.github/actions/no-attribution@main
        with:
          token: ${{ github.token }}
```

| Input | Default | |
| --- | --- | --- |
| `token` | — | needs `contents: read` and `pull-requests: read` |

The check rejects complete `Co-Authored-By:` trailers naming Codex, ChatGPT,
OpenAI (including OpenAI Codex and OpenAI ChatGPT), Claude, Claude Code,
Anthropic, GitHub Copilot, Gemini or Cursor.
Generic `AI`, `AI assistant` and `an AI assistant` credits also fail. Names are
matched as complete identities, so human coauthors such as Claudette Smith and
Jean-Claude Martin pass. The assistant mailboxes `codex@openai.com`,
`chatgpt@openai.com`, `noreply@openai.com`, `claude@anthropic.com` and
`noreply@anthropic.com` identify a credit even with a generic display name;
an ordinary employee address at a provider domain does not.

Standalone signatures beginning with `Generated by`, `Generated with`,
`Assisted by` or `Written by` followed by one of those identities fail.
Standalone `AI-assisted` and `AI-generated` also fail, including forms followed
by `by` or `with` and a supported identity. Matching ignores case and allows
terminal punctuation, indentation, bullets, emoji, Markdown emphasis and links.

The whole clause must match: explanatory prose such as “The check rejects
Generated with Claude Code signatures” passes. This is a bounded credit grammar,
not a detector for arbitrary natural-language attribution. It checks PR titles,
bodies and all paginated commit messages. Repository files, issues, comments
and Git author/committer metadata are outside its scope. An API read failure
fails the check rather than accepting unread commit messages.

Findings are `address:line:column: severity: message`. The address identifies the
subject — `pull/123/body` or `commit/<sha>` — and positions refer to the original
text, including any Markdown decoration preceding the credit.

Nothing is edited. Correct the PR title or body directly. For an offending
pushed commit, consult the maintainer about correcting its message without
rewriting shared history.

The canonical `githooks/commit-msg` applies the same grammar before a commit
exists. Its regression tests derive the identities, phrases, mailboxes and
fixture matrix from this action. Repositories copy the canonical hooks and
check them with `actions/githooks`.

Run the action's regression tests with:

```bash
node --test actions/no-attribution/no-attribution.test.mjs
```

The tests exercise the action entry point with event payloads and mocked commit
API responses served in each forge's paging style, including a pull request
whose commits span more than one page. CI runs them for PR changes, including
body edits.

## `actions/changesets`

Reports the changesets a pull request adds, under one check name so a repository
can make it required once. It passes on every pull request it can read,
the Version Packages pull request included.

```yaml
# .gitea/workflows/changesets.yml
name: Changesets

on:
  pull_request:
    types: [opened, reopened, synchronize]

permissions:
  contents: read
  pull-requests: read

jobs:
  changesets:
    name: Changeset review
    runs-on: ubuntu-latest
    steps:
      # Needs no checkout: the subject is the pull request's file list.
      - uses: HeroicLands/.github/actions/changesets@main
        with:
          token: ${{ github.token }}
```

| Input | Default | |
| --- | --- | --- |
| `token` | — | needs `contents: read` and `pull-requests: read` |

### An ordinary pull request adds one changeset per user-visible change

A changeset is a Markdown file directly under `.changeset/` other than its
README. A pull request may add as many as it has distinct user-visible changes;
each change gets its own entry. Editing an existing changeset is not an
addition.

A finding is `pull/<n>/files: error: message`, and only an API read failure
produces one. Nothing is edited.

The pull request's files are read from `GITHUB_API_URL` and followed
to the last page, so a pull request with more files than one page holds is
checked whole on Gitea as on GitHub.

Run the action's regression tests with:

```bash
node --test actions/changesets/changesets.test.mjs
```

## `actions/version-pr`

Opens or updates the Version Packages pull request on the forge the job runs
on. A new pull request opens as `WIP:` with no scheduled merge; the owner reads
the release and removes the prefix, and a later run schedules the squash merge
of the ready pull request for when its checks succeed. It speaks the Gitea API
at the runner's `GITHUB_API_URL`.

```yaml
# a step in the release job, after a checkout with history and `npm ci`
- name: Open or update the Version Packages pull request
  id: version
  uses: HeroicLands/.github/actions/version-pr@main
  with:
    token: ${{ secrets.RELEASE_BOT_TOKEN }}
```

| Input | Default | |
| --- | --- | --- |
| `token` | — | the bot's personal access token; the push and every API call use it |
| `version-script` | `changeset:version` | the npm script that versions the packages and refreshes the lockfile |
| `branch` | `changeset-release/main` | the release branch the pull request comes from |
| `base` | `main` | the branch it merges into |
| `title` | `chore(release): version packages` | the pull request's title |
| `commit-message` | `chore(release): version packages` | the release branch's one commit message |
| `author-name` | the token's login | the commit's author and committer |
| `author-email` | the token account's email | |

| Output | |
| --- | --- |
| `has-changesets` | `true` when changesets were pending and the pull request is open, `false` when none were |
| `pr-number` | the pull request's number, set with `has-changesets: true` |

`has-changesets` is the literal `false` when nothing is pending, never empty, so
a release step gated on `steps.version.outputs['has-changesets'] == 'false'`
runs exactly when a version bump has just merged.

**What a run does.**

1. **Pending?** A changeset is a Markdown file directly under `.changeset/`
   other than its README. With none, the action reports `false`, makes no API
   call and pushes nothing.
2. **Version.** It resets the release branch to the checked-out commit and runs
   `npm run <version-script>`, so the script gets a shell and a `&&` chain
   belongs in `package.json`. The script runs with the bot's identity in the
   environment, so `changeset version` with `"commit": true` can commit.
3. **One commit.** Whatever the script committed and whatever it left in the
   tree become a single commit on the checked-out commit, with the bot as
   author and committer. The repository's own git hooks run on it. Pending
   changesets that change nothing fail the run: a `private: true` package
   versions nothing unless `.changeset/config.json` sets
   `privatePackages.version`.
4. **Push.** The commit is force-pushed to the release branch with the bot's
   token, whatever token checked the tree out: every persisted `extraheader`
   and credential helper is set aside for that one push. A push made with the
   job token starts no workflow, and the bot's push does, so the pull request
   runs its checks on every regeneration. The release branch must not be
   protected.
5. **Pull request.** The open pull request from the release branch into the
   base is found by reading every page of open pull requests, 50 to a page,
   and is updated in place; with none, one is opened with the title
   `WIP: chore(release): version packages`. A pull request from a fork's
   branch of the same name is not it. The body is
   `Merging this pull request releases v<version>.` followed by that version's
   CHANGELOG section, taken by the same rule the release step uses. The pull
   request's only assignee is `toastygm`: it is set when the pull request
   opens (through the issue endpoint when the pull request endpoint leaves it
   unset) and reset on every run that finds any other assignee, so a release
   pull request is never unassigned or held by anyone else.
6. **Merge.** A pull request whose title starts with `WIP:` or `[WIP]`, which
   includes every one this run just opened, is held: no merge is scheduled, and
   the run ends. For a ready pull request the squash merge is scheduled with
   `{"Do": "squash", "merge_when_checks_succeed": true}`. Gitea answers 201
   when it schedules, and an already-scheduled response is also success. A
   405 saying `Please try again later` is retried after bounded delays. It can
   mean the forge is still checking, the pull request is conflicted, or its
   patch check failed. If it remains not mergeable, the action fails; rerunning
   the version workflow regenerates the branch when the base has changed. The
   pull request merges once branch protection's approval and required checks hold.

**A re-run keeps the reviewed branch.** When the remote release branch already
starts with this exact version commit (same parent, same tree), nothing is
pushed, so an approval stands and a release-note edit committed on top of it is
kept; the body is then read from the branch's head. Any new commit on the base
regenerates the branch from scratch, which discards those edits and, under
Gitea's "dismiss stale approvals", the approval with them. The release note is
read on the final commit.

Findings are `address: severity: message`. An API refusal names the endpoint,
the method, the status and the forge's answer, as in
`repos/HeroicLands/x/pulls: error: POST answered 403: …`; a failing git
command or version script names what ran and its exit status. The token is
never printed.

A final step, "Require a decision", fails the action with `version-pr: error: the
script ended without deciding has-changesets` when the `has-changesets` output is
neither `true` nor `false`, so a script that never ran `main()` cannot end the
action as a success with no outcome.

## `actions/release-tag`

Tags the commit that set `package.json`'s version with `v<version>` and pushes
that one tag to the checkout's remote, with the checkout's credentials.

```yaml
# a step in the release job, after a checkout with the bot's token and
# `fetch-depth: 0`
- name: Tag the version commit
  id: tag
  if: steps.changesets.outputs['has-changesets'] == 'false'
  uses: HeroicLands/.github/actions/release-tag@main
```

| Output | |
| --- | --- |
| `version` | the version `package.json` declares |
| `tag` | `v<version>` |
| `commit` | the commit that set the version, which the tag names |
| `pushed` | `true` when this run created and pushed the tag, `false` when it already existed |

**What a run does.**

1. **Nothing pending.** A pending changeset fails the run: a tree that has not
   been versioned is never tagged.
2. **The version.** It must be `X.Y.Z` with no leading zeros and an optional
   prerelease suffix. Build metadata is refused.
3. **The version commit.** The newest commit on the first-parent history of
   `HEAD` that touches `package.json` and whose parent declared another version:
   the squash-merged Version Packages pull request. A later commit that leaves
   the version alone does not move it. A shallow checkout cannot answer this
   and fails, naming `fetch-depth: 0`.
4. **The remote.** `git ls-remote --exit-code` decides. An existing tag is left
   where it is; one that names another commit is reported as a warning. A
   remote that cannot be read fails the run instead of reading as "untagged".
5. **Push.** The tag is pushed straight from the commit,
   `git push origin <commit>:refs/tags/v<version>`, and nothing else is written.

## `actions/stamp-release-milestone`

Records which release shipped each pull request and issue. When a release is
cut, the release workflow creates a milestone named after its tag, sets it on
the release's pull requests and on the issues they close, and closes it. No
person creates or sets these milestones: a pull request or issue with no
milestone is unreleased.

Both release workflows run it, `release-foundry-package.yml` once the GitHub
Release is published and `release-npm-package.yml` once it has pushed the tag,
so every caller gets it with no change of its own.

```yaml
# a step in the release job, after a checkout with `fetch-depth: 0`
- name: Stamp the release milestone
  if: steps.tag.outputs.pushed == 'true'
  continue-on-error: true
  uses: HeroicLands/.github/actions/stamp-release-milestone@main
  with:
    token: ${{ secrets.RELEASE_BOT_TOKEN }}
    tag: ${{ steps.tag.outputs.tag }}
```

| Input | Default | |
| --- | --- | --- |
| `token` | required | a forge token that writes issues and pull requests |
| `tag` | `""` | the release tag, `v<X.Y.Z>`; ignored in a backfill |
| `repository` | `""` | `owner/repo`; empty means the workflow's own repository |
| `dry-run` | `false` | `true` reads the forge, reports what it would stamp and writes nothing |
| `backfill` | `false` | `true` stamps every version tag, oldest first |

**What a run does.**

1. **The range.** The previous tag is the highest version tag below the new
   one, by semantic-version precedence, so `v0.10.0` follows `v0.9.2`. The
   release's commits are `git log --first-parent <previous>..<tag>`, the
   squash merges on the default branch. The first release of a repository has
   no previous tag and its range starts at the root, so a repository with no
   tags gets its first milestone on its first release.
2. **The pull requests.** A commit whose subject ends in `(#N)` names pull
   request N. A Version Packages commit (`chore(release): version packages`) is
   skipped, as is a commit with no `(#N)`, such as a direct push.
3. **The check against the forge.** The number in a subject is only a
   candidate. The script reads `GET /repos/{owner}/{repo}/pulls/{N}` and
   accepts the pull request only when the forge reports it merged with a
   `merge_commit_sha` equal to the commit being examined, the squash commit.
   Any other answer, a pull request that is open, merged as another commit or
   missing, puts the commit in the summary under `not stamped: number does not
   match a merged pull request`, with both commits named, and nothing it names
   is stamped. History imported from GitHub carries GitHub's pull request
   numbers in its subjects, and on Gitea those numbers name unrelated pull
   requests or issues; this check keeps them out.
4. **The issues.** Each accepted pull request's body is read from the forge. Every line
   that reads exactly `Closes #N`, with nothing else on it, names an issue the
   pull request delivered. The issue is stamped when it is closed; an open one
   is skipped.
5. **The milestone.** The milestone named after the tag, such as `v25.13.5`, is
   created when the repository has none. It is set on each pull request and
   closed issue that has **no** milestone, and then closed. An item that
   already has a milestone keeps it, whatever it is. An item counts as stamped
   only when the forge's answer to the change shows the milestone on it.
6. **The summary.** The log, and the job summary, list what was stamped, what
   kept the milestone it had, what was skipped and why, and the commits whose
   numbers do not match a merged pull request.

**Closes, not Refs.** Only a `Closes #N` line stamps an issue, which is the
organization's rule for naming the issues a pull request delivers. Gitea itself
also closes an issue on `Fixes`, `Resolves` and their variants, in any letter
case and inside a sentence; the script follows the organization's rule, not
the forge's. An issue the pull request only
mentions, with `Refs #N` or in a sentence, is not stamped, so an epic that many
pull requests refer to stays unstamped until the pull request that finishes it
says `Closes`. A line such as `Closes #12 and #13`, `Fixes #12` or
`- Closes #12` closes nothing here.

**Idempotent.** A second run on the same tag finds every item stamped and the
milestone closed, and writes nothing. A resumed release therefore repeats the
step harmlessly, and a backfill gives each item the oldest release that
contains it.

**Never fails a release.** Every error is a warning annotation and the script
exits 0; the workflow step also carries `continue-on-error` and a
`timeout-minutes` of 10, so a hung connection cannot hold back the steps after
it. An issue the forge cannot find is skipped and named in the summary. An item
the forge fails to return for any other reason, such as a server error or a
rate limit, is skipped as well and raises a warning annotation. Warning text
is escaped for the workflow command, so an error body with line breaks stays
one annotation. A tag that is
in neither the checkout nor its remote, a tag that is not `v<X.Y.Z>` or a
shallow checkout stops the stamping of that release with a warning, and the
release is unaffected. `release-npm-package.yml` pushes the tag
straight from its commit, so the action fetches the tag from `origin` when the
checkout lacks it.

**The forge must be known.** The script tells GitHub from Gitea by
`GITHUB_SERVER_URL`, which every forge runner sets, because the two address a
milestone differently: GitHub by its `number`, Gitea by its `id`. When
`GITHUB_SERVER_URL` is not set, the script warns, exits 0 and stamps nothing.
When a milestone carries no positive handle in the field the forge uses, it
stops that release with a warning before writing any item.

**The token.** The release workflows pass `RELEASE_BOT_TOKEN`, which needs the
`write:issue` scope on Gitea, covering milestones and the milestone field of
issues and pull requests, held by a user with write access to the repository.
The job token cannot do it, because callers grant it `contents: read`. A token
the forge refuses with 401 or 403 is reported once as a warning naming the
scope, nothing more is stamped, and the release goes on. To repair it, give
the bot's token `write:issue` and stamp the release by hand as below.

### Stamping by hand: dry runs and backfill

`.gitea/workflows/stamp-release-milestones.yml` runs the action from a manual
workflow in the package repository. A dry run is its default, and a backfill
is off unless asked for.

```yaml
# .gitea/workflows/release-milestones.yml — in the package repository
name: Release milestones

on:
  workflow_dispatch:
    inputs:
      tag:
        description: The release tag to stamp; ignored by a backfill
        type: string
        default: ""
      dry-run:
        description: Report what would be stamped and write nothing
        type: boolean
        default: true
      backfill:
        description: Stamp every version tag, oldest first
        type: boolean
        default: false

permissions:
  contents: read

jobs:
  stamp:
    uses: HeroicLands/.github/.gitea/workflows/stamp-release-milestones.yml@main
    with:
      tag: ${{ inputs.tag }}
      dry-run: ${{ inputs.dry-run }}
      backfill: ${{ inputs.backfill }}
    secrets:
      RELEASE_BOT_TOKEN: ${{ secrets.RELEASE_BOT_TOKEN }}
```

A backfill walks the existing version tags oldest first, stamping each with
the pull requests since the tag before it, so the past releases of a
repository get their milestones. Run it with `dry-run` first and read the
summary.

The script also runs from a local checkout with the whole history and its tags,
with the same environment the action and the runner set. `GITHUB_SERVER_URL`
is required: without it the script cannot tell the forge and writes nothing.

```bash
GITHUB_SERVER_URL=https://git.pupluppy.internal \
GITHUB_API_URL=https://git.pupluppy.internal/api/v1 \
STAMP_REPOSITORY=HeroicLands/package-build \
STAMP_TAG=v1.4.2 STAMP_DRY_RUN=true STAMP_TOKEN="$TOKEN" \
  node path/to/.github/actions/stamp-release-milestone/stamp-release-milestone.mjs
```

`STAMP_BACKFILL=true` in place of `STAMP_TAG` backfills. A dry run needs no
token for a repository the forge lets anyone read.

### Finding a pull request's release by hand

The milestone answers it on the forge. From a checkout, the release that
contains a squash-merged pull request is the oldest version tag containing its
commit:

```bash
git tag --contains <sha> --sort=version:refname | head -n 1
```

`git tag --contains <sha>` alone lists every release after it as well.

## `actions/github-release`

Publishes the GitHub Release for a tag that another forge owns. The default
`mirrored` mode waits for the push mirror and requires GitHub's tag to name the
same commit as the local tag. The `snapshot` mode waits for
`actions/github-snapshot` to push the tag and requires GitHub's tag to name a
commit with the same tree as the local tag. The explicit `artifact` mode
publishes built files against a verified commit already in the public GitHub
repository. It creates a missing version tag at that public commit without
transferring git objects or source history.

```yaml
# a step in the release job, after the tag is pushed to the forge and the
# assets are built
- name: Publish the GitHub Release
  uses: HeroicLands/.github/actions/github-release@e816d89ad1892262d1f620084a0d5787ab29b8d3
  with:
    token: ${{ secrets.GH_RELEASE_TOKEN }}
    tag: ${{ steps.decide.outputs.tag }}
    name: Release ${{ steps.decide.outputs.tag }}
    body-path: build/release-notes.md
    prerelease: ${{ steps.decide.outputs.prerelease }}
    make-latest: ${{ steps.decide.outputs.make_latest }}
    files: |
      build/dist/module.zip
      build/dist/module.json
      build/dist/*.jsonl
      build/dist/*.pdf
```

| Input | Default | |
| --- | --- | --- |
| `token` | — | a GitHub token with Contents read and write on the release repository |
| `tag` | — | the tag to release; it must exist in the checkout |
| `target-mode` | `mirrored` | `mirrored` requires the local tag's commit; `snapshot` requires a commit with the local tag's tree; `artifact` requires an explicit public commit |
| `public-target-sha` | none | full 40-character commit SHA reachable from the public default branch; required in artifact mode, forbidden in mirrored and snapshot mode |
| `name` | the tag | the release title |
| `body-path` | none | the release notes; at most 125,000 characters |
| `prerelease` | — | the literal `true` or `false` |
| `make-latest` | — | the literal `true` or `false`; `true` with `prerelease: true` is refused |
| `files` | — | newline-separated globs; mirrored and snapshot modes permit unmatched globs, artifact mode requires every pattern to match and complete ZIP/checksum pairs |
| `require-asset-digests` | `false` | require GitHub SHA-256 digests matching every file before publication and on retries; artifact mode always requires them |
| `wait-seconds` | `900` | how long to wait for the tag on GitHub: for mirror delivery, for the snapshot job's push, or after artifact tag creation |
| `poll-seconds` | `15` | the pause between checks for the tag, and for Latest |
| `api-url` | `https://api.github.com` | |
| `uploads-url` | `https://uploads.github.com` | |
| `server-url` | `https://github.com` | the host serving `releases/latest/download` |

| Output | |
| --- | --- |
| `release-url` | the release's page |
| `release-id` | the release's numeric id |

**Which repository.** The release lands in the repository
`package.json#repository.url` names, which must be
`[git+]https://github.com/<owner>/<repo>[.git]`. A Foundry manifest's
`manifest`, `download` and `flags.metadataUrl` derive from that field, so a
release made anywhere else leaves every installed copy pointing at nothing.

**Large assets.** The action reads each asset as a stream: it hashes the file
chunk by chunk and uploads it with a streamed request body and an explicit
`Content-Length`. Memory use does not grow with file size, so an asset up to
GitHub's 2 GiB limit uploads on a small runner.

**Artifact releases from private source.** Use artifact mode only for a public
repository without a push mirror; a mirror's ownership of refs conflicts with
artifact tags. Pin the shared action to a reviewed full commit SHA. The public
repository can contain
only README and LICENSE while the private forge repository builds the release
ZIP. Keep the private repository's git and LFS objects out of the public
repository. Set `package.json#repository.url` to the public release repository,
and supply its approved full commit SHA explicitly. For example,
`ART_PUBLIC_TARGET_SHA` holds a commit from the public repository's default
branch; its value is a full SHA, not a branch name:

```yaml
- name: Publish the artwork release
  uses: HeroicLands/.github/actions/github-release@e816d89ad1892262d1f620084a0d5787ab29b8d3
  with:
    token: ${{ secrets.GH_RELEASE_TOKEN }}
    tag: ${{ steps.decide.outputs.tag }}
    target-mode: artifact
    public-target-sha: ${{ vars.ART_PUBLIC_TARGET_SHA }}
    body-path: build/release-notes.md
    prerelease: "false"
    make-latest: "true"
    files: |
      build/dist/originals.zip
      build/dist/originals.zip.sha256
```

The caller builds the ZIP with its README, CHANGELOG and original artwork,
then hashes the final ZIP and writes `originals.zip.sha256`. The same two
files attach to the forge release and this GitHub release; CHANGELOG is inside
the ZIP. This action uploads the supplied bytes and does not publish to npm.

Every artifact-mode file pattern must match at least one file. Every ZIP needs
an attached same-name `.sha256` file, and every `<zip>.sha256` needs its ZIP.
Each checksum contains exactly 64 lowercase hexadecimal characters, two spaces,
the ZIP filename without a directory, and one LF. Extra whitespace, a different
filename, or a digest that does not match the actual ZIP fails before any HTTP
request. For example, after packaging the final ZIP:

```bash
cd build/dist
sha256sum originals.zip > originals.zip.sha256
```

Additional non-ZIP assets are allowed; the ZIP companion rule applies to every
ZIP in the attachment set. Mirrored mode retains its optional-glob behavior.

The action verifies `public-target-sha` with
`GET /repos/<owner>/<repo>/git/commits/<sha>`. An absent commit, a mismatched
response, a short SHA or a branch name fails. It also reads the public
repository's current default-branch HEAD and compares that HEAD with the
explicit target using `GET /repos/<owner>/<repo>/compare/<head>...<target>`.
Only `identical` or `behind` with matching base and merge-base commits passes:
the target must be that public HEAD or one of its ancestors. A commit reachable
only through a fork, an ahead or divergent commit, or a private repository
fails before any write. The default branch proves reachability; it does not
replace the caller's explicit target SHA. The action creates a missing tag with
`POST /repos/<owner>/<repo>/git/refs`, naming only that verified public commit.
An existing tag, including an annotated tag, must resolve to the same commit.
A competing tag creation is read back and checked; a conflict is never
force-updated. No branch or default-branch target is inferred. A repeat run
verifies the public commit and tag again before checking the release assets.

**Before any request.** The inputs are checked; every glob is expanded, and an
empty file, two files sharing a name, or a name GitHub rewrites on upload fails
the run. Every Foundry manifest among the files (a JSON file with `manifest` or
`download`) must carry the addresses a release serves:

| Field | Must be |
| --- | --- |
| `manifest` | `https://github.com/<owner>/<repo>/releases/latest/download/<the manifest's own file name>` |
| `download` | `https://github.com/<owner>/<repo>/releases/download/<tag>/<a file of this release>` |
| `flags.metadataUrl`, when present | the same shape as `download` |
| `version`, when present | the tag without its leading `v` |

**Then, in order.**

1. **The tag on GitHub, at the right commit.** In mirrored mode, the commit
   the tag names in the checkout is the expected one. The action polls
   `GET /repos/<owner>/<repo>/git/ref/tags/<tag>`, following an annotated tag
   to its commit. A 404 keeps waiting; a commit other than the expected one
   fails the run before anything is written, because a release is never
   attached to a tag the mirror delivered differently. After `wait-seconds` it
   fails, saying the push mirror has not delivered the tag to GitHub and to
   re-run once it has. In snapshot mode, the tree the tag names in the
   checkout is the expected one. The action polls the same address. Once the
   tag appears, it reads the tree of the tag's commit with
   `GET /repos/<owner>/<repo>/git/commits/<sha>`. The same tree is a success,
   whether the tag names a snapshot commit or the forge commit itself. Another
   tree fails at once, naming the tag, both tree ids and the time waited,
   because the snapshot job never moves a tag it has pushed. After
   `wait-seconds` it fails, saying the snapshot job has not pushed the tag.
   Artifact mode verifies its explicit public commit and
   creates only a missing tag, as described above.
2. **An existing release.** A published release for the tag whose assets match
   the files by name, size and digest, and whose prerelease flag matches, is a
   success with nothing written. One that differs fails the run: a published
   release is never edited here. A draft for the tag, found by reading every
   page of releases, is reused and its fields brought up to date.
3. **Draft.** Otherwise a draft is created with the tag, name, body and
   prerelease flag. Mirrored and snapshot modes omit `target_commitish`. Artifact mode
   supplies the verified public SHA as `target_commitish`, so a tag that
   disappears during creation cannot select the repository's default branch.
4. **Upload.** Every asset already on the draft is deleted, then each file is
   uploaded with its size and a content type by extension (`.zip`
   `application/zip`, `.json` `application/json`, `.pdf` `application/pdf`,
   anything else `application/octet-stream`).
5. **Check.** The draft's assets are read back: each file present, uploaded,
   of its size and available digest, and nothing else. Mirrored mode compares
   a digest when GitHub supplies one. Artifact mode requires GitHub's
   SHA-256 digest on every asset, including on a repeat publication; a missing
   digest fails instead of accepting size alone. A mismatch fails the run and
   the draft stays unpublished.
6. **Publish.** One update sets `draft: false`, `prerelease`, and `make_latest`
   as the string `"true"` or `"false"`. A draft is invisible to
   `releases/latest`, so no installed copy fetches a release whose assets are
   still uploading.
7. **Prove Latest.** With `make-latest: true`, `GET /releases/latest` must name
   the tag, and `https://github.com/<owner>/<repo>/releases/latest/download/<file>`
   must redirect to this tag's copy of every file and resolve to its size,
   requested without credentials as Foundry requests it. A release that is
   public but not served there fails the run, since the manifest address still
   serves the previous version. With `make-latest: false`, `releases/latest`
   must not name the tag.

A re-run after any failure resumes: a draft is reused, a published and complete
release passes straight to the Latest proof.

**The token.** A fine-grained personal access token whose resource owner is
the organisation, limited to the releasing repositories, with **Contents: read
and write** and nothing else. It is passed by name, as `GH_RELEASE_TOKEN`; the
API calls carry it, and the download check sends no credentials.

Findings are `address: severity: message`: the API path for a refusal or a
mismatch, the file for a local problem, the input's name for an input.

Run both actions' regression tests with:

```bash
node --test actions/version-pr/version-pr.test.mjs actions/github-release/github-release.test.mjs
```

## `runners/`

The Dockerfiles for the Gitea Actions runners' job images. See
[`runners/README.md`](runners/README.md).

## Internal site deployment and the release CDN

The reusable [internal deployment workflow](.gitea/workflows/deploy-internal-site.yml)
consumes a site the caller built and replaces the package's trees on atlas:
`www/<package>/` always, and `cdn/<package>/` when the caller names a set file
and passes the website pictures from the same build. Both trees are staged and
validated before the deployment credential is used, and no delete reaches
outside the package's two directories. Public release deployment goes through
Cloudflare Pages.

The release [CDN workflow](.gitea/workflows/publish-package-cdn.yml) publishes
one release's website image ZIP to the public Cloudflare R2 bucket. The
operator gives the release `tag` and pastes the ZIP's SHA-256 as `checksum`.
The ZIP comes from that release on the caller's GitHub mirror, the repository
with the caller's own full name, and must carry the exact name
`<contentPackage>-website-<version>.zip`. It uses the existing R2 secrets and
writes nothing internal. See the
[publishing guide](docs/internal-site-publishing.md) for caller inputs, the
artifact/receipt format, credential setup and scoped developer checks.

## `actions/gitea-release`

This action stages selected release assets on Gitea and returns paths containing
verified copies of the uploaded bytes. It checks that the local and remote tag
name the checkout commit. It creates a draft release with the supplied channel
and release notes, uploads missing assets, reads every asset back and publishes
the release. An existing asset must match the selected file. A published release
must contain exactly the selected assets; a mismatch fails without editing it.
A draft with matching assets can resume an interrupted upload.

The action takes `token`, `tag`, `prerelease`, `files`, and an optional
`body-path`. The token needs repository write access. `files` is a
newline-separated list of file patterns. The `files` output lists the verified
copies under `build/gitea-release` for a subsequent release publisher.
