# Nightly site previews

The shared workflow `.gitea/workflows/nightly-preview.yml` builds a package's
site from `main` and publishes it to the internal preview host at
`https://www.preview.pupluppy.internal/<package>/`. A package with pictures can
also publish them: the same build writes the website pictures, and the publish
replaces `https://cdn.preview.pupluppy.internal/<package>/` with them. The
preview host answers only on the LAN and the VPN. A package repository calls
the workflow once a night on a schedule, and by hand from its Actions page.

## A caller

The caller lives in the package repository as
`.gitea/workflows/nightly-preview.yml`:

```yaml
name: Nightly site preview

on:
    schedule:
        - cron: "30 10 * * *"
    workflow_dispatch:

permissions:
    contents: read

jobs:
    preview:
        uses: HeroicLands/.github/.gitea/workflows/nightly-preview.yml@<sha> # main
        with:
            package: harn
        secrets:
            PREVIEW_SSH_PRIVATE_KEY: ${{ secrets.PREVIEW_SSH_PRIVATE_KEY }}
            RELEASE_BOT_TOKEN: ${{ secrets.RELEASE_BOT_TOKEN }}
            PACKAGE_BUILD_GITHUB_API_TOKEN: ${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}
```

`<sha>` is a commit of this repository's `main`, written in full. `package` is
the `contentPackage` of the caller's `package-build.config.yaml`, the folder the
build writes under `build/site/`. It holds lowercase letters and digits only.

A package that publishes its pictures adds two inputs:

```yaml
with:
    package: thalorna
    cdn-set: alt-art.json
    cdn-set-name: Thalorna illustrated
```

| Input          | Default | Purpose                                                      |
| -------------- | ------- | ------------------------------------------------------------ |
| `package`      | none    | The package prefix; required                                 |
| `cdn-set`      | empty   | The set file the CDN tree carries; set, the pictures publish |
| `cdn-set-name` | empty   | The set's display name; required with `cdn-set`              |

`cdn-set` names the set file written at `<package>/<cdn-set>` on the CDN. The
file lists the pictures the Foundry package leaves out, in the shape
`package-build cdn publish` writes. It is a plain `.json` name and never
`default.json`, which names the set the Foundry package ships. With `cdn-set`
empty, the run publishes pages alone and leaves the package's CDN tree as it
is.

The `workflow_dispatch` trigger puts a Run workflow button on the repository's
Actions page. A manual run on `main` takes no inputs and does exactly what the
nightly run does, on the same runner label. A run on any other branch is
skipped. Both jobs also need the repository variable `HL_DEPLOY_ENABLED` set to
`true`.

## The schedule

Gitea reads a cron expression in UTC. The nightly window is midnight to 04:00
Pacific time, so every start lies between 08:00 and 11:00 UTC. The `nightly`
runner runs one job at a time, so each repository starts at its own time:

| Repository | Package    | Cron          | Start, UTC |
| ---------- | ---------- | ------------- | ---------- |
| hl-harn    | `harn`     | `30 10 * * *` | 10:30      |
| hl-commons | `commons`  | `40 10 * * *` | 10:40      |
| thalorna   | `thalorna` | `50 10 * * *` | 10:50      |

A job that starts while another nightly job runs waits for it in the queue.

## What a run does

The `build` job runs on the `nightly` label. It checks out `main` and runs
`npm ci`. It then runs the checks of `actions/nightly-checks` with the
package-build the lockfile pins:

- `Site preview build` runs `npm run build:deps` and
  `package-build site build --root preview.pupluppy.internal`.
- `Website image build`, only with `cdn-set`, first runs
  `package-build website-images --check-environment --check-network`. That
  command checks that the runner's `python3`, `venv` module, pip and PyPI
  access work for drawn image recipes, and reads no content. The nightly
  check then runs `npm run build:deps` and
  `package-build website-images --out build/website-images`. The second
  dependency fetch reads the download cache the first one filled. The
  environment check needs package-build 25.13.36 or later.

When a check fails, `actions/nightly-report` files the issue
`Nightly check failed: <repository>: <check>`, comments on it while the check
keeps failing, and closes it when a night passes. The job uploads `build/site/`
only when every check passed. With `cdn-set`, it also requires exactly one
website ZIP, uploads `build/website-images/`, and reports the ZIP's SHA-256 as
the job output `website-sha256`.

The `publish` job runs only when the whole build job succeeded. It runs on
`ubuntu-latest` in the concurrency group `internal-site-<package>`, like
`deploy-internal-site.yml`, so both publishers share one sender lock. It checks
out the trusted helper in `actions/internal-site-deploy` at the commit the
workflow pins. These steps hold no credential:

1. `publish.mjs stage-website`, only with `cdn-set`, checks the ZIP against
   `website-sha256` and against the `website-images.json` it carries. It then
   writes the pictures and the set file to `publication/cdn/<package>/`.
2. `publish.mjs manifest` inventories and validates the pages and the staged
   CDN tree.

`publish.mjs publish` then accepts the build only when its commit is on `main`
and is not older than the published tree. It replaces `www/<package>/` and,
with `cdn-set`, `cdn/<package>/` on atlas. It reads the set file and the new
receipt back over HTTPS.
[Internal site publishing](internal-site-publishing.md) describes the artifact,
the order of the transfers, the delete rules and the receipt.

A failed check publishes nothing and deletes nothing, so the preview keeps the
last good pages and pictures.

## Tests

```bash
npm ci --prefix ci
node --test ci/nightly-preview.test.mjs ci/internal-site-helper-pins.test.mjs
```
