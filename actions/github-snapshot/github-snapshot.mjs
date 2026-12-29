/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Publish a repository to GitHub as snapshot commits built from the forge,
 * one for each release, instead of the forge's commit history.
 *
 * A snapshot commit has exactly the tree of the forge commit it stands for.
 * Its parent is the previous snapshot. Its message is fixed text:
 * `Release v<version>` for a release tag, and `Snapshot <YYYY-MM-DD>` for a
 * snapshot of `main`. Its author and committer are `HeroicLands
 * <noreply@heroiclands.org>`, and both dates are the forge commit's committer
 * date, so building the same snapshot twice gives the same commit id.
 *
 * Three modes:
 *
 * - `release` builds the snapshot of one release tag. Its parent is the
 *   snapshot of the tag before it in version order, which must already exist.
 *   GitHub's `main` and the tag move to the snapshot in one atomic push.
 * - `daily` builds a snapshot of the forge's `main` when its tree differs
 *   from the previous snapshot's, and moves GitHub's `main` to it.
 * - `backfill` builds a fresh chain with one snapshot for every release tag,
 *   oldest version first, or one snapshot of the forge's `main` when there is
 *   no release tag. It moves GitHub's `main` to the last snapshot and each tag
 *   to its own snapshot in one push. With `SNAPSHOT_FORCE=true` that push is
 *   forced.
 *
 * The forge's `main` is fetched by name as `refs/remotes/origin/main`. The
 * checkout's `HEAD` is never read, so a run started from another branch still
 * publishes `main`.
 *
 * Before it writes anything, a backfill lists every GitHub ref it leaves in
 * place: each branch other than `main`, and each tag that is not one of the
 * release tags it re-points. The list goes to the log and the job summary,
 * because those refs still expose the forge's history. With
 * `SNAPSHOT_DELETE_OTHER_REFS=true` and `SNAPSHOT_FORCE=true`, the backfill
 * deletes them in a second push after the chain is pushed. Without both, it
 * deletes nothing and says which refs remain.
 *
 * Every snapshot is recorded on the forge under `refs/snapshots/<tag>`, or
 * `refs/snapshots/main` for a snapshot of `main`. The ref names an annotated
 * tag object whose target is the snapshot commit and whose message is
 * `forge-commit <id>`. The records are fetched first, so a rerun reuses the
 * snapshot it recorded and pushes nothing GitHub already has, and the whole
 * chain is rebuildable from the forge alone. A record is written after the
 * GitHub push succeeds; a rerun after a failed record write rebuilds the same
 * commit id, finds it on GitHub and writes the record. A daily snapshot's
 * message carries the date of its run, so a rerun on a later day builds a
 * different commit. A daily run therefore looks at GitHub's `main` first. When
 * it is not the recorded snapshot, its message starts with `Snapshot `, its
 * author and committer are the snapshot identity and it descends from the
 * recorded snapshot, the run records it at once. Its forge commit is the commit
 * on the forge's `main` with its tree and committer date. The recorded commit
 * is then the parent of any new snapshot, so a change on the forge's `main`
 * since the failed run gives a second snapshot on top of the first.
 *
 * Outside a forced backfill, a push to GitHub is refused unless GitHub's
 * `main` is absent or is an ancestor of the new snapshot, and a tag already on
 * GitHub at another commit is refused. A rerun of an older release, whose
 * snapshot GitHub's `main` already contains, pushes only a missing tag.
 *
 * The GitHub credential reaches git through an askpass helper that reads it
 * from the environment. It never appears in an argument, a URL or the log. Any
 * `http.*.extraheader` the checkout persisted is reset for the GitHub calls.
 * The forge records are pushed with the checkout's own credentials.
 *
 * The environment:
 *
 * | Variable | |
 * | --- | --- |
 * | `SNAPSHOT_TOKEN` | the GitHub credential with contents write access |
 * | `SNAPSHOT_MODE` | `release`, `daily` or `backfill`; empty means `release` |
 * | `SNAPSHOT_TAG` | the release tag; empty means `GITHUB_REF_NAME` |
 * | `SNAPSHOT_TAG_PATTERN` | the `git tag --list` pattern of release tags; empty means `v*` |
 * | `SNAPSHOT_FORCE` | `true` forces the backfill's push; ignored in other modes |
 * | `SNAPSHOT_DELETE_OTHER_REFS` | `true`, with `SNAPSHOT_FORCE=true`, makes the backfill delete the GitHub refs it leaves in place; ignored in other modes |
 * | `GITHUB_STEP_SUMMARY` | the job summary file, which the runner sets |
 * | `SNAPSHOT_DATE` | the date in a daily message; empty means today in UTC |
 * | `SNAPSHOT_REMOTE` | the GitHub remote; empty means `https://github.com/<GITHUB_REPOSITORY>.git` |
 * | `GITHUB_REPOSITORY` | the caller's `owner/repo`, which the runner sets |
 * @module
 */

import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isEntryPoint } from "../lib/entry.mjs";
import { extraHeaderResets } from "../version-pr/version-pr.mjs";

/** The prefix every line this script prints carries. */
const NAME = "github-snapshot";

/** The author and committer of every snapshot commit and record. */
export const IDENTITY = {
  name: "HeroicLands",
  email: "noreply@heroiclands.org",
};

/** The namespace on the forge that holds the snapshot records. */
export const RECORDS = "refs/snapshots";

/** The record name of a snapshot of `main`. */
const MAIN = "main";

/** The local ref that holds the forge's `main`, fetched by name. */
const FORGE_MAIN = "refs/remotes/origin/main";

/** The local ref that holds GitHub's `main` while a daily run inspects it. */
const GITHUB_MAIN = "refs/github-snapshot/main";

/** A failure that ends the run with one finding. */
export class Finding extends Error {}

/**
 * The version a release tag names: the text after its leading non-digits,
 * `X.Y.Z` with an optional prerelease and optional build metadata.
 *
 * @param {string} tag the tag
 * @returns {{version: string, core: number[], pre: string[]} | undefined}
 */
export function parseVersion(tag) {
  const match =
    /^[^0-9]*((\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?)(?:\+[0-9A-Za-z.-]+)?$/.exec(
      tag,
    );
  if (!match) return undefined;
  const version = match[1].replace(/\+.*$/, "");
  return {
    version,
    core: [match[2], match[3], match[4]].map(Number),
    pre: match[5] ? match[5].split(".") : [],
  };
}

/**
 * Order two release tags by semantic version. A prerelease comes before its
 * release; prerelease identifiers compare numerically when both are numbers.
 *
 * @param {string} a a tag that `parseVersion` accepts
 * @param {string} b a tag that `parseVersion` accepts
 * @returns {number}
 */
export function compareTags(a, b) {
  const x = /** @type {NonNullable<ReturnType<typeof parseVersion>>} */ (
    parseVersion(a)
  );
  const y = /** @type {NonNullable<ReturnType<typeof parseVersion>>} */ (
    parseVersion(b)
  );
  for (let i = 0; i < 3; i += 1)
    if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i += 1) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === q) continue;
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return x.pre.length - y.pre.length;
}

/** The message of a release snapshot. */
export const releaseMessage = (version) => `Release v${version}`;

/** The message of a snapshot of `main`. */
export const dailyMessage = (date) => `Snapshot ${date}`;

/**
 * Run git in `cwd`. A non-zero exit throws a finding unless its status is in
 * `allow`.
 *
 * @param {string} cwd
 * @param {string[]} args
 * @param {{allow?: number[], inherit?: boolean, env?: Record<string, string>, input?: string}} [options]
 * @returns {{status: number, stdout: string}}
 */
function git(cwd, args, { allow = [], inherit = false, env = {}, input } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    input,
    stdio: inherit ? ["pipe", "inherit", "inherit"] : "pipe",
  });
  if (result.error)
    throw new Finding(`could not run git: ${result.error.message}`);
  const status = result.status ?? 1;
  if (status !== 0 && !allow.includes(status)) {
    const why = inherit
      ? "see the output above"
      : (result.stderr || result.stdout).trim();
    throw new Finding(`\`git ${args.join(" ")}\` exited ${status}: ${why}`);
  }
  return { status, stdout: inherit ? "" : result.stdout.trim() };
}

/** The commit a revision names, or `undefined` when it names none. */
function commitOf(cwd, rev) {
  const result = git(
    cwd,
    ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`],
    { allow: [1, 128] },
  );
  return result.status === 0 ? result.stdout : undefined;
}

/** The tree of a commit. */
const treeOf = (cwd, commit) =>
  git(cwd, ["rev-parse", `${commit}^{tree}`]).stdout;

/** Whether `ancestor` is `descendant` or one of its ancestors; a missing object is not. */
function isAncestor(cwd, ancestor, descendant) {
  if (!commitOf(cwd, ancestor)) return false;
  return (
    git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant], {
      allow: [1],
    }).status === 0
  );
}

/** The forge commit's committer date as a git date, `<seconds> +0000`. */
const dateOf = (cwd, commit) =>
  `${git(cwd, ["log", "-1", "--format=%ct", commit]).stdout} +0000`;

/**
 * The snapshot a record names, and the forge commit it was built from, or
 * `undefined` when there is no record.
 *
 * @param {string} cwd
 * @param {string} name the tag, or `main`
 * @returns {{snapshot: string, forge: string} | undefined}
 */
export function readRecord(cwd, name) {
  const ref = `${RECORDS}/${name}`;
  const snapshot = commitOf(cwd, ref);
  if (!snapshot) return undefined;
  const body = git(cwd, ["cat-file", "-p", ref], { allow: [128] }).stdout;
  const forge = /^forge-commit ([0-9a-f]{40,64})$/m.exec(body)?.[1];
  if (!forge)
    throw new Finding(
      `${ref} names no forge commit; run a backfill to rebuild the records`,
    );
  return { snapshot, forge };
}

/** Write a record locally: an annotated tag object under `refs/snapshots/<name>`. */
function writeRecord(cwd, name, snapshot, forge, date) {
  const tag = git(cwd, ["mktag"], {
    input:
      `object ${snapshot}\ntype commit\ntag ${name}\n` +
      `tagger ${IDENTITY.name} <${IDENTITY.email}> ${date}\n\nforge-commit ${forge}\n`,
  }).stdout;
  git(cwd, ["update-ref", `${RECORDS}/${name}`, tag]);
}

/**
 * Build a snapshot commit with the neutral identity and the forge commit's
 * date on both sides.
 *
 * @param {string} cwd
 * @param {{tree: string, parent?: string, message: string, date: string}} spec
 * @returns {string} the commit
 */
function commitTree(cwd, { tree, parent, message, date }) {
  const args = [
    "-c",
    "commit.gpgSign=false",
    "commit-tree",
    tree,
    ...(parent ? ["-p", parent] : []),
    "-F",
    "-",
  ];
  return git(cwd, args, {
    input: `${message}\n`,
    env: {
      GIT_AUTHOR_NAME: IDENTITY.name,
      GIT_AUTHOR_EMAIL: IDENTITY.email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: IDENTITY.name,
      GIT_COMMITTER_EMAIL: IDENTITY.email,
      GIT_COMMITTER_DATE: date,
    },
  }).stdout;
}

/**
 * Run `fn` with git arguments and an environment that authenticate to GitHub
 * through an askpass helper. The helper reads the credential from the
 * environment, so it never reaches an argument list.
 *
 * @template T
 * @param {string} cwd
 * @param {string} token
 * @param {(auth: {args: string[], env: Record<string, string>}) => T} fn
 * @returns {T}
 */
function withGithubAuth(cwd, token, fn) {
  const listing = git(
    cwd,
    ["config", "--get-regexp", "^http\\..*extraheader$"],
    { allow: [1] },
  ).stdout;
  const dir = mkdtempSync(
    join(process.env.RUNNER_TEMP || tmpdir(), "github-snapshot-"),
  );
  const askpass = join(dir, "askpass.sh");
  try {
    writeFileSync(
      askpass,
      "#!/bin/sh\ncase \"$1\" in\n  [Uu]sername*) printf '%s\\n' x-access-token ;;\n" +
        "  *) printf '%s\\n' \"$SNAPSHOT_GITHUB_TOKEN\" ;;\nesac\n",
    );
    chmodSync(askpass, 0o700);
    return fn({
      args: [...extraHeaderResets(listing), "-c", "credential.helper="],
      env: {
        GIT_ASKPASS: askpass,
        GIT_TERMINAL_PROMPT: "0",
        SNAPSHOT_GITHUB_TOKEN: token,
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * GitHub's branches and tags, as ref name to the object id the ref holds.
 *
 * @returns {Map<string, string>}
 */
function githubRefs(cwd, remote, auth) {
  const { stdout } = git(
    cwd,
    [...auth.args, "ls-remote", "--heads", "--tags", remote],
    { env: auth.env },
  );
  const refs = new Map();
  for (const line of stdout.split("\n")) {
    const [id, ref] = line.trim().split(/\s+/);
    if (id && ref && !ref.endsWith("^{}")) refs.set(ref, id);
  }
  return refs;
}

/** The release tags in the checkout that match `pattern`, oldest version first. */
function releaseTags(cwd, pattern) {
  const listed = git(cwd, ["tag", "--list", pattern])
    .stdout.split("\n")
    .filter(Boolean);
  for (const tag of listed.filter((tag) => !parseVersion(tag))) {
    console.log(
      `${NAME}: warning: ${tag} matches ${pattern} but names no X.Y.Z version; it is skipped`,
    );
  }
  return listed.filter((tag) => parseVersion(tag)).sort(compareTags);
}

/** Write a step output, when the runner provides somewhere to write it. */
function output(env, name, value) {
  if (env.GITHUB_OUTPUT)
    appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

/** Append Markdown to the job summary, when the runner provides one. */
function summary(env, text) {
  if (env.GITHUB_STEP_SUMMARY)
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

/**
 * The forge's `main`, fetched by name. Throws when the forge has no `main`.
 *
 * @param {string} cwd
 * @returns {string} the commit
 */
function forgeMain(cwd) {
  const fetched = git(
    cwd,
    [
      "fetch",
      "--quiet",
      "--no-tags",
      "origin",
      `+refs/heads/main:${FORGE_MAIN}`,
    ],
    {
      allow: [1, 128],
    },
  );
  const commit = fetched.status === 0 ? commitOf(cwd, FORGE_MAIN) : undefined;
  if (!commit)
    throw new Finding(
      "could not fetch main from the forge; nothing was pushed",
    );
  return commit;
}

/**
 * The GitHub refs a backfill leaves in place: every branch other than `main`
 * and every tag that is not one of the release tags it re-points.
 *
 * @param {Map<string, string>} github
 * @param {Set<string>} repointed the release tags, as `refs/tags/<tag>`
 * @returns {string[]}
 */
export function otherRefs(github, repointed) {
  return [...github.keys()]
    .filter((ref) =>
      ref.startsWith("refs/heads/")
        ? ref !== "refs/heads/main"
        : ref.startsWith("refs/tags/") && !repointed.has(ref),
    )
    .sort();
}

/**
 * Report the refs a backfill leaves in place, in the log and the job summary.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} refs
 * @param {boolean} deleting whether this run deletes them after the chain is pushed
 */
function reportOtherRefs(env, refs, deleting) {
  const lines = ["## GitHub refs outside the snapshot chain", ""];
  if (!refs.length) {
    lines.push(
      "GitHub holds no branch other than `main` and no tag other than the release tags.",
    );
    console.log(
      `${NAME}: GitHub holds no ref outside main and the release tags.`,
    );
  } else {
    lines.push(
      `GitHub holds ${refs.length} ref(s) other than \`main\` and the release tags this backfill re-points:`,
      "",
      ...refs.map((ref) => `- \`${ref}\``),
      "",
      deleting
        ? "This run deletes them after the chain is pushed."
        : "They still expose the forge's history. Run the backfill again with " +
            "`force: true` and `delete-other-refs: true` to delete them.",
    );
    console.log(
      `${NAME}: GitHub refs outside main and the release tags:\n  ${refs.join("\n  ")}`,
    );
    if (!deleting) {
      console.log(
        `${NAME}: warning: these ${refs.length} ref(s) still expose the forge's history on GitHub; ` +
          "run the backfill with force and delete-other-refs to delete them.",
      );
    }
  }
  summary(env, lines.join("\n"));
}

/**
 * GitHub's `main`, when it is a daily snapshot that a run already published but
 * did not record. It must be a commit by the snapshot identity whose message
 * starts with `Snapshot `, and it must descend from the recorded snapshot. Its
 * forge commit is the commit in the history of the forge's `main` with the same
 * tree and the same committer date.
 *
 * @returns {{snapshot: string, forge: string} | undefined}
 */
function publishedDaily(cwd, remote, auth, current, recorded) {
  if (!current || current === recorded) return undefined;
  git(
    cwd,
    [
      ...auth.args,
      "fetch",
      "--quiet",
      "--no-tags",
      remote,
      `+refs/heads/main:${GITHUB_MAIN}`,
    ],
    {
      env: auth.env,
    },
  );
  const snapshot = commitOf(cwd, GITHUB_MAIN);
  if (!snapshot || snapshot !== current) return undefined;
  const identity = `${IDENTITY.name} <${IDENTITY.email}>`;
  const [subject, author, committer, tree, date] = git(cwd, [
    "log",
    "-1",
    "--format=%s%n%an <%ae>%n%cn <%ce>%n%T%n%ct",
    snapshot,
  ]).stdout.split("\n");
  if (
    !subject.startsWith("Snapshot ") ||
    author !== identity ||
    committer !== identity
  )
    return undefined;
  if (recorded && !isAncestor(cwd, recorded, snapshot)) return undefined;
  const history = git(cwd, [
    "log",
    "--format=%H %T %ct",
    FORGE_MAIN,
  ]).stdout.split("\n");
  const forge = history
    .map((line) => line.split(" "))
    .find(([, t, d]) => t === tree && d === date)?.[0];
  if (!forge) {
    throw new Finding(
      `GitHub's main ${snapshot} is an unrecorded snapshot, but no commit on the forge's main has its tree ` +
        "and date; nothing was pushed. Run the backfill with force to rebuild the chain",
    );
  }
  return { snapshot, forge };
}

/**
 * The refspec that moves GitHub's `main` to `snapshot`, or none when `main`
 * already holds it or already contains it. Throws when `main` holds a commit
 * the snapshot does not descend from.
 */
function mainUpdate(cwd, current, snapshot) {
  if (current === snapshot) return [];
  if (current === undefined || isAncestor(cwd, current, snapshot))
    return [`${snapshot}:refs/heads/main`];
  if (isAncestor(cwd, snapshot, current)) return [];
  throw new Finding(
    `GitHub's main is at ${current}, which is not an ancestor of the snapshot ${snapshot}; ` +
      "nothing was pushed. Run the backfill with force to replace GitHub's history",
  );
}

/** The refspec that creates the tag at `snapshot` on GitHub, or none when it is there. */
function tagUpdate(current, tag, snapshot) {
  if (current === snapshot) return [];
  if (current === undefined) return [`${snapshot}:refs/tags/${tag}`];
  throw new Finding(
    `GitHub's tag ${tag} names ${current}, not the snapshot ${snapshot}; nothing was pushed. ` +
      "Run the backfill with force to re-point the tags",
  );
}

/** Push the records to the forge with the checkout's credentials. */
function pushRecords(cwd, names, force) {
  if (!names.length) return;
  const refspecs = names.map(
    (name) => `${force ? "+" : ""}${RECORDS}/${name}:${RECORDS}/${name}`,
  );
  git(cwd, ["push", "--atomic", "origin", ...refspecs], { inherit: true });
}

/**
 * The snapshot of one release tag: the recorded one, or a new one chained on
 * the previous tag's record.
 */
function releaseSnapshot(cwd, tag, tags) {
  const commit = commitOf(cwd, `refs/tags/${tag}`);
  if (!commit) throw new Finding(`the tag ${tag} is not in the checkout`);
  const index = tags.indexOf(tag);
  if (index < 0)
    throw new Finding(
      `${tag} is not a release tag: it must match the tag pattern and name X.Y.Z`,
    );
  const recorded = readRecord(cwd, tag);
  if (recorded) {
    if (recorded.forge !== commit) {
      throw new Finding(
        `${RECORDS}/${tag} was built from ${recorded.forge}, but ${tag} names ${commit}; ` +
          "run the backfill to rebuild the chain",
      );
    }
    return { commit, snapshot: recorded.snapshot, built: false };
  }
  const previous = index > 0 ? tags[index - 1] : undefined;
  const parent = previous ? readRecord(cwd, previous)?.snapshot : undefined;
  if (previous && !parent) {
    throw new Finding(
      `${previous}, the release before ${tag}, has no snapshot; snapshot it first or run the backfill`,
    );
  }
  const version = /** @type {NonNullable<ReturnType<typeof parseVersion>>} */ (
    parseVersion(tag)
  ).version;
  const snapshot = commitTree(cwd, {
    tree: treeOf(cwd, commit),
    parent,
    message: releaseMessage(version),
    date: dateOf(cwd, commit),
  });
  return { commit, snapshot, built: true };
}

/**
 * Run one mode.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [cwd]
 */
export async function main(env = process.env, cwd = process.cwd()) {
  const mode = env.SNAPSHOT_MODE || "release";
  if (!["release", "daily", "backfill"].includes(mode)) {
    throw new Finding(
      `mode ${JSON.stringify(mode)} is not release, daily or backfill`,
    );
  }
  const pattern = env.SNAPSHOT_TAG_PATTERN || "v*";
  const force = mode === "backfill" && env.SNAPSHOT_FORCE === "true";
  const deleteOthers =
    mode === "backfill" && env.SNAPSHOT_DELETE_OTHER_REFS === "true";
  const repository = env.GITHUB_REPOSITORY;
  if (!env.SNAPSHOT_REMOTE && !repository)
    throw new Finding("GITHUB_REPOSITORY is not set");
  const remote = env.SNAPSHOT_REMOTE || `https://github.com/${repository}.git`;
  const token = env.SNAPSHOT_TOKEN ?? "";
  if (!token) throw new Finding("no GitHub credential was given");

  git(cwd, ["fetch", "--quiet", "origin", `+${RECORDS}/*:${RECORDS}/*`]);

  /** @type {{name: string, commit: string, snapshot: string}[]} */
  const records = [];
  /** @type {string[]} */
  let refspecs = [];
  /** @type {string[]} */
  let deletions = [];
  /** @type {string} */
  let tip;

  withGithubAuth(cwd, token, (auth) => {
    const github = githubRefs(cwd, remote, auth);

    if (mode === "release") {
      const tag = env.SNAPSHOT_TAG || env.GITHUB_REF_NAME || "";
      if (!tag) throw new Finding("no release tag was given");
      const { commit, snapshot, built } = releaseSnapshot(
        cwd,
        tag,
        releaseTags(cwd, pattern),
      );
      if (built) records.push({ name: tag, commit, snapshot });
      refspecs = [
        ...mainUpdate(cwd, github.get("refs/heads/main"), snapshot),
        ...tagUpdate(github.get(`refs/tags/${tag}`), tag, snapshot),
      ];
      tip = snapshot;
    } else if (mode === "daily") {
      const commit = forgeMain(cwd);
      const tree = treeOf(cwd, commit);
      const recorded = readRecord(cwd, MAIN);
      const current = github.get("refs/heads/main");
      let base = recorded?.snapshot;
      const published = publishedDaily(cwd, remote, auth, current, base);
      if (published) {
        writeRecord(
          cwd,
          MAIN,
          published.snapshot,
          published.forge,
          dateOf(cwd, published.forge),
        );
        pushRecords(cwd, [MAIN], true);
        base = published.snapshot;
        console.log(
          `${NAME}: GitHub's main ${base.slice(0, 7)} is an unrecorded snapshot; it is recorded.`,
        );
      }
      let snapshot;
      if (base && treeOf(cwd, base) === tree) {
        snapshot = base;
        console.log(
          `${NAME}: the tree of main is unchanged since ${snapshot.slice(0, 7)}; no snapshot is made.`,
        );
      } else {
        const date = env.SNAPSHOT_DATE || new Date().toISOString().slice(0, 10);
        snapshot = commitTree(cwd, {
          tree,
          parent: base,
          message: dailyMessage(date),
          date: dateOf(cwd, commit),
        });
        records.push({ name: MAIN, commit, snapshot });
      }
      refspecs = mainUpdate(cwd, current, snapshot);
      tip = snapshot;
    } else {
      const tags = releaseTags(cwd, pattern);
      const date = env.SNAPSHOT_DATE || new Date().toISOString().slice(0, 10);
      const sources = tags.length
        ? tags.map((tag) => ({
            name: tag,
            rev: `refs/tags/${tag}`,
            message: releaseMessage(parseVersion(tag)?.version),
          }))
        : [{ name: MAIN, rev: forgeMain(cwd), message: dailyMessage(date) }];
      /** @type {string | undefined} */
      let parent;
      for (const source of sources) {
        const commit = commitOf(cwd, source.rev);
        if (!commit) throw new Finding(`${source.rev} names no commit`);
        parent = commitTree(cwd, {
          tree: treeOf(cwd, commit),
          parent,
          message: source.message,
          date: dateOf(cwd, commit),
        });
        records.push({ name: source.name, commit, snapshot: parent });
      }
      tip = /** @type {string} */ (parent);
      const wanted = [
        ["refs/heads/main", tip],
        ...records
          .filter((r) => r.name !== MAIN)
          .map((r) => [`refs/tags/${r.name}`, r.snapshot]),
      ];
      const repointed = new Set(wanted.slice(1).map(([ref]) => ref));
      const others = otherRefs(github, repointed);
      reportOtherRefs(env, others, deleteOthers && force);
      if (deleteOthers && !force && others.length) {
        throw new Finding(
          "delete-other-refs deletes GitHub refs only together with force: true; nothing was pushed",
        );
      }
      if (deleteOthers && force) deletions = others.map((ref) => `:${ref}`);
      const changed = wanted.filter(([ref, id]) => github.get(ref) !== id);
      if (force) {
        refspecs = changed.map(([ref, id]) => `+${id}:${ref}`);
      } else {
        refspecs = changed.flatMap(([ref, id]) =>
          ref === "refs/heads/main"
            ? mainUpdate(cwd, github.get(ref), id)
            : tagUpdate(github.get(ref), ref.slice("refs/tags/".length), id),
        );
      }
    }

    if (refspecs.length) {
      git(cwd, [...auth.args, "push", "--atomic", remote, ...refspecs], {
        inherit: true,
        env: auth.env,
      });
      console.log(
        `${NAME}: pushed ${refspecs.map((spec) => spec.replace(/^.*:/, "")).join(", ")} to GitHub.`,
      );
    } else {
      console.log(
        `${NAME}: GitHub already holds the snapshot ${tip.slice(0, 7)}; nothing was pushed.`,
      );
    }

    if (deletions.length) {
      git(cwd, [...auth.args, "push", "--atomic", remote, ...deletions], {
        inherit: true,
        env: auth.env,
      });
      console.log(
        `${NAME}: deleted ${deletions.map((spec) => spec.slice(1)).join(", ")} from GitHub.`,
      );
    }
  });

  const changedRecords = records.filter(
    (record) => readRecord(cwd, record.name)?.snapshot !== record.snapshot,
  );
  for (const record of changedRecords)
    writeRecord(
      cwd,
      record.name,
      record.snapshot,
      record.commit,
      dateOf(cwd, record.commit),
    );
  pushRecords(
    cwd,
    changedRecords.map((record) => record.name),
    mode !== "release",
  );

  output(env, "snapshot", /** @type {string} */ (tip));
  output(env, "pushed", refspecs.length || deletions.length ? "true" : "false");
}

if (isEntryPoint(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    if (!(error instanceof Finding)) throw error;
    console.error(`${NAME}: error: ${error.message}`);
    process.exit(1);
  }
}
