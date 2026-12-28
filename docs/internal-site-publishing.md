# Internal site publishing

One build writes a package's pages and its website pictures. One deploy then
replaces both of the package's trees on atlas: the pages under
`https://www.preview.pupluppy.internal/<package>/` and the pictures under
`https://cdn.preview.pupluppy.internal/<package>/`. The shared
`.gitea/workflows/deploy-internal-site.yml` consumes artifacts produced by an
earlier job in the same run, and `nightly-preview.yml` does the same for the
nightly build. Both execute trusted deployment tools from `HeroicLands/.github`,
never package source code or a build command. Public release deployments use
Cloudflare Pages and their own projects and Worker routes.

## Build job

Use a normally published package-build release supporting `site build --root`.
Fetch the package's declared dependencies, then build the pages with the
explicit internal root and the pictures in the same job:

```bash
package-build site build --root preview.pupluppy.internal
package-build website-images --out build/website-images
```

The root forms both origins the publisher accepts: pages and links use
`https://www.preview.pupluppy.internal`, and assets use
`https://cdn.preview.pupluppy.internal`. `website-images` writes
`<package>-website-<version>.zip` and its `.sha256` file. A package with no
pictures writes no ZIP and publishes pages alone.

The build job needs no deployment credentials and uploads nothing to a host.
It uploads two artifacts with the ordinary upload-artifact action:

```text
<artifact-name>/
  site/
    _headers
    thalorna/
      index.html
      404.html
      ...other generated pages, fonts and search files...

<website-artifact-name>/
  thalorna-website-1.4.2.zip
  thalorna-website-1.4.2.zip.sha256
```

The build job also reports the ZIP's SHA-256 as a job output. The hash
travels in the workflow's job outputs, not inside an artifact, and the deploy
job checks the downloaded ZIP against it. The deploy workflow only downloads
artifacts from its own run.

## Internal deploy job

Call the workflow after the build job, only for main/nonrelease publication:

```yaml
internal:
    needs: build
    if: ${{ github.ref == 'refs/heads/main' }}
    uses: HeroicLands/.github/.gitea/workflows/deploy-internal-site.yml@main
    with:
        artifact-name: internal-pages
        website-artifact-name: internal-pictures
        website-sha256: ${{ needs.build.outputs.website-sha256 }}
        cdn-set: alt-art.json
        cdn-set-name: Thalorna illustrated
        package: thalorna
        source-sha: ${{ github.sha }}
    secrets:
        PREVIEW_SSH_PRIVATE_KEY: ${{ secrets.PREVIEW_SSH_PRIVATE_KEY }}
```

| Input                   | Default                             | Purpose                                            |
| ----------------------- | ----------------------------------- | -------------------------------------------------- |
| `artifact-name`         | required                            | Artifact holding `site/`                           |
| `package`               | required                            | Lowercase letters/digits; the package prefix       |
| `source-sha`            | required                            | Full 40-character SHA used by the build            |
| `cdn-set`               | empty                               | Set file name; set, the CDN tree is replaced too   |
| `cdn-set-name`          | empty                               | The set's display name; required with `cdn-set`    |
| `website-artifact-name` | empty                               | Artifact holding the website ZIP and its `.sha256` |
| `website-sha256`        | empty                               | The ZIP's SHA-256 from the build job's outputs     |
| `node-version`          | organization Node target, else `24` | Trusted publisher runtime                          |

With `cdn-set` empty, the deploy replaces pages only and leaves the package's
CDN tree as it is. `cdn-set` is a plain `.json` file name other than
`default.json`, which names the set the Foundry package ships.

Before any credential is in the job, the trusted helper prepares both trees:

1. `publish.mjs stage-website publication website` checks the ZIP. The website
   directory must hold exactly `<package>-website-<version>.zip` and its
   `.sha256`. The ZIP must hash to `website-sha256`, and the `.sha256` file
   must record the same hash. Every member must be listed once in the
   `website-images.json` the ZIP carries first, with its exact size and
   SHA-256, under `icons/` or `images/`. The helper writes the members to
   `publication/cdn/<package>/`, then writes the set file there. The set file
   lists the pictures the Foundry package leaves out, addressed on the preview
   CDN, in the shape `package-build cdn publish` writes.
2. `publish.mjs manifest publication` inventories `site/` and, with `cdn-set`,
   `cdn/`, writes `publication.json` and validates the result.

The job requires `HL_DEPLOY_ENABLED=true`, runs on Gitea and main only, and
uses the caller's ordinary job token for read-only main/ancestry queries.
`PREVIEW_SSH_PRIVATE_KEY` is the sole named secret. It authenticates the dedicated
`preview-publish` account at atlas, whose forced-rrsync receiver is rooted at
`/srv/preview` and permits no remote shell. Atlas's checked-in ED25519 identity
is pinned exclusively: every transfer ignores the runner's SSH configuration
and global host-key file. Runtime key discovery is not used.

The publisher validates the complete publication before its
credential-bearing step, then validates it again before acquiring a sender
lock. It accepts
`published receipt <= candidate <= current main` by commit ancestry. An older
build can publish while main advances, but it cannot replace a newer publication
or publish divergent history. The sender's persistent package lock and workflow
serialization cover the whole sequence of pictures, pages and receipt on the
single publication runner host.

Each tree is replaced, not overwritten. After a complete transfer, the
package's directory holds exactly the files the build wrote, and every other
file in it is deleted. The transfers run in this order under one lock:

1. With `cdn-set`, the new pictures and set file are written to
   `cdn/<package>/` without deleting anything, so every picture the new pages
   use exists before the pages change.
2. `www/<package>/` is replaced.
3. With `cdn-set`, `cdn/<package>/` is replaced: files the new build did not
   write are deleted.
4. With `cdn-set`, the set file is read back over HTTPS and compared with the
   manifest.
5. The completion receipt is written and read back.

The end state matches a delete followed by a full upload. Old pages never
point at pictures that are already deleted, and the host never serves an empty
tree. Each transfer uses delayed updates and delayed deletion with ordinary
directory and file modes.

The delete is confined to the package:

- The package prefix must be lowercase letters and digits, starting with a
  letter. It cannot hold a slash, a dot or an empty segment.
- Every transfer names `www/<package>/` or `cdn/<package>/` as its destination,
  relative to the receiver's root. The helper checks the destination's shape
  again just before it starts rsync. The bare `www/` and `cdn/` roots are
  never a destination.
- Every file key is checked for traversal, links and special files, and must
  sit under `site/<package>/`, `site/_headers` or `cdn/<package>/`.
- Just before a replacing transfer, the helper lists its source again and
  refuses to start when the list differs from the manifest. A source that
  changed or emptied after validation cannot erase a tree.
- A CDN tree must hold its set file and at least one picture, and pages must
  hold the homepage, `404.html` and `_headers`.

On atlas, the forced command `rrsync -wo -munge /srv/preview` confines every
write to `/srv/preview`; within it, these checks confine each publication to
its own package. Sibling packages and files directly under `www/` or `cdn/`
are never touched.

The previous completion receipt is protected during the page transfer; a new
receipt is written only after every transfer succeeds. Publication completes
only after an HTTPS readback serves that receipt with the candidate source
SHA. A missing, hidden or mismatched receipt or set file fails the job.
This is file-level publication, not an atomic tree replacement. An interrupted
transfer can leave some updated files; it leaves the previous receipt until a
complete publication succeeds. Private temporary identity, host-pin and file
list files are removed on success or failure. Cancellation terminates the local
transfer process group before cleanup.

## Artifact and receipt contract

`publication.json` is a UTF-8 JSON object with:

- `schemaVersion: 1`
- `package` and `sourceSha`, matching the trusted workflow inputs
- `builtAt`, an ISO timestamp including milliseconds and `Z`
- `baseUrl: https://www.preview.pupluppy.internal/<package>/`
- `assetsOrigin: https://cdn.preview.pupluppy.internal`
- `cdnSet`, the set file name from the trusted workflow input, or `null` for a
  publication of pages alone
- `pageCount`, the actual package `index.html` count within the declared bounds
- `files`, an array of `{ key, bytes, sha256 }` for every payload file

Keys are relative to the publication root. Only `site/_headers` and
`site/<package>/**` are accepted, plus `cdn/<package>/**` when `cdnSet` is set. Every declared file must match its nonnegative
byte count and SHA-256 digest; empty auxiliary files are allowed. Extra/missing
files, duplicate paths,
traversal, links, special files and authored `.preview-publication.json` files
are refused. The homepage must contain a nonempty `main`; the package's
`index.html`, `404.html` and deployment-root `_headers` are mandatory. With
`cdnSet`, `cdn/<package>/<cdnSet>` and at least one picture are mandatory, and
without it a `cdn/` tree is refused. No `assets.json`, source/provenance files
outside the package trees or HTML rewriting belong in the publication.

The completion receipt is served at
`https://www.preview.pupluppy.internal/<package>/.preview-publication.json`.
It contains schema version, package, source SHA, build/publish timestamps, base
URL, assets origin and page count. No asset-closure manifest is required. A
missing receipt allows a first publication attempt, but its completion receipt
must become readable over HTTPS before that attempt succeeds. An invalid or
unreadable receipt fails closed.

The preview certificate chains to the Pupluppy Home Root CA 2026-12, a private
root. The publisher connects only to the two preview origins, so it carries no
other root. The helper carries that root as `pupluppy-root.crt` and checks it against
its pinned SHA-256 fingerprint. Before it reads the receipt, it adds the root to
the process's default trust store beside the public roots, so the runner needs
no system change. This uses `tls.setDefaultCACertificates`, which needs Node
24.5 or later. Deploy jobs expose no additional workflow
outputs.

## Release CDN publication

`.gitea/workflows/publish-package-cdn.yml` writes the public Cloudflare R2
bucket behind `https://cdn.heroiclands.org` and nothing else. The internal CDN
is written only by the site publication above. Neither site building nor page
deployment starts it. It publishes the website image ZIP that a release
attaches, `<package>-website-<version>.zip`, together with the
`.sha256` file beside it. Here `<package>` is the `contentPackage` that the
release's `package-build.config.yaml` declares.

The release comes from the caller's GitHub mirror. The mirror is the GitHub
repository with the same full name as the forge repository that runs the job,
such as `HeroicLands/thalorna`. The workflow takes that name from the runner's
`github.repository` and passes it to the helper as `RELEASE_REPOSITORY`. No
input names a repository, so an operator cannot point the job at another one.

The operator supplies two release inputs:

- `tag`: the release tag, such as `v1.4.2`.
- `checksum`: the 64-digit SHA-256 of the website ZIP. Copy it from the first
  field of the release's `.sha256` asset.

`set`, `name` and `dry-run` pass through to
`package-build cdn publish --dest cloudflare`, which keeps its set and dry-run semantics. A dry
run lists what would upload and writes nothing.

The job runs no code from the release. It checks out the tag into `release/`
as data, without installing its dependencies. The trusted helper then works in
these steps:

1. `npm ci --ignore-scripts` installs the package-build pinned by
   `actions/cdn-publisher/package-lock.json`. Install scripts stay disabled.
2. `publish.mjs cdn-fetch` reads the release's `package.json` as data. Its
   `repository.url` must name the mirror, and its version must match the tag.
   The pinned package-build's own configuration loader reads `contentPackage`
   in a child process that holds no credential. Together they give the exact
   ZIP name.
3. `cdn-fetch` asks GitHub for the release of the tag in the mirror. The release
   must be published, carry that tag, and belong to the mirror. The ZIP and its
   `.sha256` must be attached to that release under their exact names. Each
   asset's API address must sit under the mirror, and each download address
   must name the mirror, the tag and the asset. The helper downloads both into
   `website-release/`. The ZIP must hash to `checksum`, and the `.sha256` file
   must record the same hash and the same name.
4. `publish.mjs cdn` repeats the release tree checks. It requires
   `website-release/` to hold exactly the expected ZIP and its `.sha256`, and
   checks the ZIP against `checksum` again. It then runs the pinned publisher in
   `release/` with `--dest cloudflare --zip`. Only this step receives CDN
   credentials.

A matching checksum identifies the bytes. The mirror, tag and asset checks
establish that those bytes are the website ZIP of that release.

The helper refuses a release tree that holds `package-build.config.mjs`,
`.env` or `.env.local`, or that holds no YAML configuration or two of them. An
`.mjs` configuration is code, and the environment files would change the
publisher's settings. A `package.json` that names another repository stops the
job. So do a draft release, a release or asset from another repository or tag,
a ZIP under any other name, a missing asset and a hash mismatch. Each of these
stops the job before any CDN credential is used.

`PACKAGE_BUILD_GITHUB_API_TOKEN` is optional and read-only. Pass it by name to
raise GitHub's API rate limit. The helper sends it only to
`https://api.github.com`. The asset download that GitHub redirects to receives
no token.

Pass `CDN_ENDPOINT`, `CDN_BUCKET`, `CDN_ACCESS_KEY_ID` and
`CDN_SECRET_ACCESS_KEY` by name. They are optional in the shared workflow
declaration because a dry run needs none of them; the publisher checks them
before it writes. The workflow takes no SSH key.

## Developer checks

The helper uses only built-in Node modules. The real local transfer fixture
also requires `rsync`; the parity workflow installs it when the job image lacks
it. Workflow fixtures use the scoped `ci` dependency manifest. The CDN fixtures
also need the pinned publisher, installed with install scripts disabled:

```bash
npm ci --prefix ci
npm ci --ignore-scripts --no-audit --no-fund --prefix actions/cdn-publisher
node --test ci/internal-site-deploy.test.mjs ci/site-cdn-publication.test.mjs ci/cdn-release.test.mjs ci/workflows.test.mjs
```

The CDN fixtures run the pinned publisher on a website ZIP it writes itself.
They dry-run that ZIP to Cloudflare with no credential in the publisher's
environment, and stage the same kind of ZIP into a CDN tree. A preloaded module answers every request offline, and
the fixtures check that the dry run only reads the CDN.

Fixtures exercise artifact rejection, website ZIP staging and its refusals,
actual local rsync replacement of both trees with siblings preserved, the
transfer order, monotonic publication and HTTPS readback, abort/SIGTERM
process-group cleanup, pinned-key cleanup, release ZIP verification and the
shared workflow contract. The nested deletion fixture runs the sender's own
generated file inventory. They do not deploy pages or contact atlas, Gitea,
GitHub or Cloudflare.
