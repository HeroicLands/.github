# Broken-link form in repositories with local issue templates

GitHub uses a repository's own issue templates and ignores the organization
defaults in this repository. A repository with local templates therefore needs
its own copy of the shared broken-link form.

## Repositories that need the copy

Each repository below has local templates and a `config.yml` with
`blank_issues_enabled: false`.

| Repository                        | Role                           | Copy the form |
| --------------------------------- | ------------------------------ | ------------- |
| `thalorna`                        | content, publishes to the site | required      |
| `Song-of-Heroic-Lands-FoundryVTT` | content, publishes to the site | required      |
| `package-build`                   | toolchain                      | optional      |
| `fonts`                           | toolchain                      | optional      |
| `emacs`                           | toolchain                      | optional      |

`site`, `hl-harn` and `HarnMaster-3-FoundryVTT` have no local issue templates.
They receive the form from the organization defaults and need no copy.

## The change in each repository

Make both changes on the repository's Gitea default branch. The existing mirror
publishes them to GitHub.

1. Add `.github/ISSUE_TEMPLATE/broken-link.yml` as an exact copy of the file in
   this repository.
2. In `.github/ISSUE_TEMPLATE/config.yml`, set `blank_issues_enabled: true`.
   Keep every entry under `contact_links` as it is.

Setting `blank_issues_enabled: true` keeps the plain issue form available for
the reporting path that `HeroicLands/package-build#1102` uses.

## Keeping the copies current

When the shared form changes, copy it again into each repository in the table.
