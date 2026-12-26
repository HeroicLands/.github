# Nightly site previews

The shared workflow `.gitea/workflows/nightly-preview.yml` builds a package's
site from `main` and publishes it to the internal preview host at
`https://www.preview.pupluppy.internal/<package>/`. The preview host answers only
on the LAN and the VPN. A package repository calls the workflow once a night on
a schedule, and by hand from its Actions page.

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

The `build` job runs on the `nightly` label. It checks out `main`, runs
`npm ci`, then `npm run build:deps` and
`package-build site build --root preview.pupluppy.internal` with the
package-build the lockfile pins. The build runs as the one check of
`actions/nightly-checks`. When it fails, `actions/nightly-report` files the
issue `Nightly check failed: <repository>: Site preview build`, comments on it
while the build keeps failing, and closes it when a night passes. The job
uploads `build/site/` only when the build passed.

The `publish` job runs only after a successful build. It runs on
`ubuntu-latest` in the concurrency group `internal-site-<package>`, like
`deploy-internal-site.yml`, so both publishers share one sender lock. It checks
out the trusted helper in `actions/internal-site-deploy` at the commit the
workflow pins. `publish.mjs manifest` inventories and validates the pages before
any credential is in the job. `publish.mjs publish` then accepts the build only
when its commit is on `main` and is not older than the published tree. It
transfers `www/<package>/` to atlas and reads the new receipt back over HTTPS.
[Internal site publishing](internal-site-publishing.md) describes the artifact,
the transfer and the receipt.

A failed build publishes nothing, so the preview keeps the last good tree.

## Tests

```bash
npm ci --prefix ci
node --test ci/nightly-preview.test.mjs ci/internal-site-helper-pins.test.mjs
```
