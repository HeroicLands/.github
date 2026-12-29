/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  compareTags,
  dailyMessage,
  parseVersion,
  releaseMessage,
} from "./github-snapshot.mjs";

const action = new URL("./github-snapshot.mjs", import.meta.url).pathname;

const scratch = [];
after(() =>
  scratch.forEach((dir) => rmSync(dir, { recursive: true, force: true })),
);

/** Git with no global or system configuration, so nothing on this machine leaks in. */
const isolated = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
for (const key of Object.keys(isolated))
  if (/^(GIT_(AUTHOR|COMMITTER)_|GITHUB_|SNAPSHOT_)/.test(key))
    delete isolated[key];
/** An internal identity, which must never reach GitHub. */
const who = [
  "-c",
  "user.name=Insider",
  "-c",
  "user.email=insider@forge.internal",
];
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env: isolated, encoding: "utf8" }).trim();
const maybe = (cwd, ...args) => {
  const result = spawnSync("git", args, {
    cwd,
    env: isolated,
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : undefined;
};

/**
 * A forge (bare), a checkout of it and a bare repository standing in for
 * GitHub. GitHub's pre-receive hook appends every push it receives to a log,
 * one block per push.
 */
function world() {
  const dir = mkdtempSync(join(tmpdir(), "github-snapshot-"));
  scratch.push(dir);
  const forge = join(dir, "forge.git");
  const github = join(dir, "github.git");
  const work = join(dir, "work");
  const log = join(dir, "pushes.log");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", forge], {
    env: isolated,
  });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", github], {
    env: isolated,
  });
  execFileSync("git", ["init", "-q", "-b", "main", work], { env: isolated });
  git(work, "remote", "add", "origin", forge);
  writeFileSync(
    join(github, "hooks", "pre-receive"),
    `#!/bin/sh\ncat >> '${log}'\necho --- >> '${log}'\n`,
  );
  chmodSync(join(github, "hooks", "pre-receive"), 0o755);
  return { dir, forge, github, work, log };
}

/** Commit a change on the forge's main, with an internal author and a chatty message. */
function change(
  work,
  file,
  content,
  message = "Change it (#12)\n\nCloses #12\n\nCo-authored-by: Insider <insider@forge.internal>",
) {
  writeFileSync(join(work, file), content);
  git(work, "add", "-A");
  git(work, ...who, "commit", "-q", "-m", message);
  git(work, "push", "-q", "origin", "main");
  return git(work, "rev-parse", "HEAD");
}

/** Tag HEAD with an annotated tag and push it to the forge. */
function release(work, tag) {
  git(work, ...who, "tag", "-a", "-m", `${tag} from the forge, see #9`, tag);
  git(work, "push", "-q", "origin", tag);
  return git(work, "rev-parse", `${tag}^{commit}`);
}

/** A fresh checkout of the forge, as the job's checkout step makes one. */
function checkout(w) {
  const dir = join(w.dir, `checkout-${Math.random().toString(36).slice(2)}`);
  execFileSync("git", ["clone", "-q", w.forge, dir], { env: isolated });
  return dir;
}

/** Run the action in a checkout, returning its exit status, output, step outputs and job summary. */
function run(w, cwd, env) {
  const out = join(w.dir, `output-${Math.random().toString(36).slice(2)}`);
  const summary = join(w.dir, `summary-${Math.random().toString(36).slice(2)}`);
  writeFileSync(out, "");
  writeFileSync(summary, "");
  const child = spawnSync(process.execPath, [action], {
    cwd,
    env: {
      ...isolated,
      GITHUB_OUTPUT: out,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_REPOSITORY: "HeroicLands/scratch",
      SNAPSHOT_REMOTE: w.github,
      SNAPSHOT_TOKEN: "test-token-value",
      ...env,
    },
    encoding: "utf8",
  });
  const outputs = Object.fromEntries(
    readFileSync(out, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(/=(.*)/s).slice(0, 2)),
  );
  return {
    status: child.status,
    stdout: child.stdout,
    stderr: child.stderr,
    outputs,
    summary: readFileSync(summary, "utf8"),
  };
}

const pushes = (w) =>
  existsSync(w.log)
    ? readFileSync(w.log, "utf8").split("---\n").filter(Boolean)
    : [];
const refsOf = (repo) =>
  maybe(repo, "for-each-ref", "--format=%(refname) %(objectname)") ?? "";
const message = (repo, commit) => git(repo, "log", "-1", "--format=%B", commit);

test("versions sort semantically, with a prerelease before its release", () => {
  const tags = ["v1.10.0", "v1.2.0", "v1.2.0-rc.10", "v1.2.0-rc.2", "v0.9.9"];
  assert.deepEqual([...tags].sort(compareTags), [
    "v0.9.9",
    "v1.2.0-rc.2",
    "v1.2.0-rc.10",
    "v1.2.0",
    "v1.10.0",
  ]);
  assert.equal(parseVersion("v25.13.27")?.version, "25.13.27");
  assert.equal(parseVersion("latest"), undefined);
  assert.equal(releaseMessage("25.13.27"), "Release v25.13.27");
  assert.equal(dailyMessage("2026-12-24"), "Snapshot 2026-12-24");
});

test("a release tag gives one snapshot with the tag's tree, the previous snapshot as parent and the fixed message", () => {
  const w = world();
  change(w.work, "README.md", "# one\n");
  const first = release(w.work, "v0.1.0");
  change(w.work, "README.md", "# two\n");
  const second = release(w.work, "v0.2.0");

  const one = run(w, checkout(w), {
    SNAPSHOT_MODE: "release",
    SNAPSHOT_TAG: "v0.1.0",
  });
  assert.equal(one.status, 0, one.stderr);
  const two = run(w, checkout(w), {
    SNAPSHOT_MODE: "release",
    GITHUB_REF_NAME: "v0.2.0",
  });
  assert.equal(two.status, 0, two.stderr);

  const snap1 = one.outputs.snapshot;
  const snap2 = two.outputs.snapshot;
  assert.equal(two.outputs.pushed, "true");
  assert.equal(
    git(w.github, "rev-parse", `${snap2}^{tree}`),
    git(w.forge, "rev-parse", `${second}^{tree}`),
  );
  assert.equal(
    git(w.github, "rev-parse", `${snap1}^{tree}`),
    git(w.forge, "rev-parse", `${first}^{tree}`),
  );
  assert.equal(git(w.github, "rev-parse", `${snap2}^`), snap1);
  assert.equal(
    maybe(w.github, "rev-parse", "--verify", "--quiet", `${snap1}^`),
    undefined,
    "the first snapshot is a root",
  );
  assert.equal(message(w.github, snap2), "Release v0.2.0");
  assert.equal(git(w.github, "rev-list", "--count", "main"), "2");

  // The forge records the mapping: the ref peels to the snapshot and names the forge commit.
  assert.equal(
    git(w.forge, "rev-parse", "refs/snapshots/v0.2.0^{commit}"),
    snap2,
  );
  assert.match(
    git(w.forge, "cat-file", "-p", "refs/snapshots/v0.2.0"),
    new RegExp(`^forge-commit ${second}$`, "m"),
  );
  assert.ok(
    !`${one.stdout}${one.stderr}${two.stdout}${two.stderr}`.includes(
      "test-token-value",
    ),
    "the token is logged",
  );
});

test("a rerun makes no commit and pushes nothing", () => {
  const w = world();
  change(w.work, "README.md", "# one\n");
  release(w.work, "v1.0.0");
  const first = run(w, checkout(w), { SNAPSHOT_TAG: "v1.0.0" });
  assert.equal(first.status, 0, first.stderr);
  const github = refsOf(w.github);
  const forge = refsOf(w.forge);
  const before = pushes(w).length;

  const again = run(w, checkout(w), { SNAPSHOT_TAG: "v1.0.0" });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.outputs.pushed, "false");
  assert.equal(again.outputs.snapshot, first.outputs.snapshot);
  assert.equal(pushes(w).length, before, "GitHub received a push");
  assert.equal(refsOf(w.github), github);
  assert.equal(refsOf(w.forge), forge);
});

test("no trailer, forge reference or internal address reaches GitHub", () => {
  const w = world();
  change(w.work, "README.md", "# one\n");
  release(w.work, "v2.3.4");
  const result = run(w, checkout(w), { SNAPSHOT_TAG: "v2.3.4" });
  assert.equal(result.status, 0, result.stderr);
  const raw = git(w.github, "cat-file", "-p", result.outputs.snapshot);
  const [headers, ...body] = raw.split("\n\n");
  assert.equal(body.join("\n\n"), "Release v2.3.4");
  assert.match(
    headers,
    /^author HeroicLands <noreply@heroiclands\.org> \d+ \+0000$/m,
  );
  assert.match(
    headers,
    /^committer HeroicLands <noreply@heroiclands\.org> \d+ \+0000$/m,
  );
  for (const leak of [
    "forge.internal",
    "Insider",
    "Co-authored-by",
    "#12",
    "#9",
    "Closes",
  ]) {
    assert.ok(!raw.includes(leak), `the snapshot carries ${leak}`);
  }
  // The GitHub tag is lightweight, so the forge tag's tagger and message stay behind.
  assert.equal(git(w.github, "cat-file", "-t", "refs/tags/v2.3.4"), "commit");
});

test("the tag points at the snapshot and is pushed with main in one push", () => {
  const w = world();
  change(w.work, "README.md", "# one\n");
  release(w.work, "v0.1.0");
  const result = run(w, checkout(w), { SNAPSHOT_TAG: "v0.1.0" });
  assert.equal(result.status, 0, result.stderr);
  const blocks = pushes(w);
  assert.equal(blocks.length, 1, "more than one push reached GitHub");
  assert.match(
    blocks[0],
    new RegExp(`${result.outputs.snapshot} refs/heads/main`),
  );
  assert.match(
    blocks[0],
    new RegExp(`${result.outputs.snapshot} refs/tags/v0.1.0`),
  );
  assert.equal(
    git(w.github, "rev-parse", "refs/tags/v0.1.0"),
    result.outputs.snapshot,
  );
});

test("a snapshot that does not descend from GitHub's main is refused outside a backfill", () => {
  const w = world();
  change(w.work, "README.md", "# one\n");
  release(w.work, "v0.1.0");
  // GitHub carries the mirrored forge history, which no snapshot descends from.
  git(w.work, "push", "-q", w.github, "main");
  const github = refsOf(w.github);
  const before = pushes(w).length;

  const result = run(w, checkout(w), { SNAPSHOT_TAG: "v0.1.0" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not an ancestor of the snapshot/);
  assert.equal(refsOf(w.github), github);
  assert.equal(pushes(w).length, before);
  assert.equal(
    maybe(w.forge, "rev-parse", "--verify", "--quiet", "refs/snapshots/v0.1.0"),
    undefined,
    "a refused push is recorded",
  );
});

test("a backfill over three tags gives three chained snapshots and re-points the tags, only with force", () => {
  const w = world();
  const forgeCommits = [];
  for (const [i, tag] of ["v1.0.0", "v1.10.0", "v1.2.0"].entries()) {
    change(w.work, "README.md", `# ${i}\n`);
    forgeCommits.push(release(w.work, tag));
  }
  // GitHub carries the mirrored history and tags.
  git(w.work, "push", "-q", w.github, "main", "--tags");
  const mirrored = refsOf(w.github);

  const refused = run(w, checkout(w), { SNAPSHOT_MODE: "backfill" });
  assert.equal(refused.status, 1);
  assert.equal(
    refsOf(w.github),
    mirrored,
    "an unforced backfill rewrote GitHub",
  );

  const result = run(w, checkout(w), {
    SNAPSHOT_MODE: "backfill",
    SNAPSHOT_FORCE: "true",
  });
  assert.equal(result.status, 0, result.stderr);
  const chain = git(w.github, "rev-list", "--reverse", "main").split("\n");
  assert.equal(chain.length, 3);
  assert.deepEqual(
    chain.map((commit) => message(w.github, commit)),
    ["Release v1.0.0", "Release v1.2.0", "Release v1.10.0"],
  );
  const byTag = {
    "v1.0.0": forgeCommits[0],
    "v1.2.0": forgeCommits[2],
    "v1.10.0": forgeCommits[1],
  };
  for (const [i, tag] of ["v1.0.0", "v1.2.0", "v1.10.0"].entries()) {
    assert.equal(
      git(w.github, "rev-parse", `refs/tags/${tag}`),
      chain[i],
      `${tag} is not re-pointed`,
    );
    assert.equal(
      git(w.github, "rev-parse", `${chain[i]}^{tree}`),
      git(w.forge, "rev-parse", `${byTag[tag]}^{tree}`),
    );
    assert.equal(
      git(w.forge, "rev-parse", `refs/snapshots/${tag}^{commit}`),
      chain[i],
    );
  }

  // The next release chains on the backfill from a fresh checkout.
  change(w.work, "README.md", "# next\n");
  release(w.work, "v1.11.0");
  const next = run(w, checkout(w), { SNAPSHOT_TAG: "v1.11.0" });
  assert.equal(next.status, 0, next.stderr);
  assert.equal(git(w.github, "rev-parse", "main^"), chain[2]);

  // A second backfill rebuilds the same ids and pushes nothing.
  const before = pushes(w).length;
  const again = run(w, checkout(w), {
    SNAPSHOT_MODE: "backfill",
    SNAPSHOT_FORCE: "true",
  });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.outputs.pushed, "false");
  assert.equal(pushes(w).length, before, "GitHub received a push");
});

test("a daily snapshot is made only when the tree changed", () => {
  const w = world();
  change(w.work, "README.md", "# one\n");

  const first = run(w, checkout(w), {
    SNAPSHOT_MODE: "daily",
    SNAPSHOT_DATE: "2026-12-01",
  });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(message(w.github, "main"), "Snapshot 2026-12-01");
  assert.equal(git(w.github, "rev-parse", "main"), first.outputs.snapshot);

  // A commit that leaves the tree alone gives no snapshot.
  git(w.work, ...who, "commit", "-q", "--allow-empty", "-m", "Nothing changes");
  git(w.work, "push", "-q", "origin", "main");
  const before = pushes(w).length;
  const same = run(w, checkout(w), {
    SNAPSHOT_MODE: "daily",
    SNAPSHOT_DATE: "2026-12-02",
  });
  assert.equal(same.status, 0, same.stderr);
  assert.equal(same.outputs.pushed, "false");
  assert.equal(same.outputs.snapshot, first.outputs.snapshot);
  assert.equal(pushes(w).length, before);

  const head = change(w.work, "README.md", "# two\n");
  const changed = run(w, checkout(w), {
    SNAPSHOT_MODE: "daily",
    SNAPSHOT_DATE: "2026-12-03",
  });
  assert.equal(changed.status, 0, changed.stderr);
  assert.equal(message(w.github, "main"), "Snapshot 2026-12-03");
  assert.equal(git(w.github, "rev-parse", "main^"), first.outputs.snapshot);
  assert.equal(
    git(w.github, "rev-parse", "main^{tree}"),
    git(w.forge, "rev-parse", `${head}^{tree}`),
  );
  assert.match(
    git(w.forge, "cat-file", "-p", "refs/snapshots/main"),
    new RegExp(`^forge-commit ${head}$`, "m"),
  );
});

/** Install a pre-receive hook that refuses every push, or remove it. */
function refuse(repo, on) {
  const hook = join(repo, "hooks", "pre-receive");
  if (!on) return rmSync(hook, { force: true });
  writeFileSync(hook, "#!/bin/sh\necho refused >&2\nexit 1\n");
  chmodSync(hook, 0o755);
}

/** A checkout on a feature branch whose tree differs from the forge's main. */
function featureCheckout(w) {
  const dir = checkout(w);
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "README.md"), "# unreleased work\n");
  git(dir, "add", "-A");
  git(dir, ...who, "commit", "-q", "-m", "Work in progress");
  return dir;
}

test("a daily snapshot started from a feature branch publishes the forge's main", () => {
  const w = world();
  const head = change(w.work, "README.md", "# main\n");
  const result = run(w, featureCheckout(w), {
    SNAPSHOT_MODE: "daily",
    SNAPSHOT_DATE: "2026-12-01",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    git(w.github, "rev-parse", "main^{tree}"),
    git(w.forge, "rev-parse", `${head}^{tree}`),
  );
  assert.match(
    git(w.forge, "cat-file", "-p", "refs/snapshots/main"),
    new RegExp(`^forge-commit ${head}$`, "m"),
  );
});

test("a backfill without release tags started from a feature branch publishes the forge's main", () => {
  const w = world();
  const head = change(w.work, "README.md", "# main\n");
  const result = run(w, featureCheckout(w), {
    SNAPSHOT_MODE: "backfill",
    SNAPSHOT_DATE: "2026-12-01",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    git(w.github, "rev-parse", "main^{tree}"),
    git(w.forge, "rev-parse", `${head}^{tree}`),
  );
  assert.equal(message(w.github, "main"), "Snapshot 2026-12-01");
});

test("a daily snapshot fails clearly when the forge has no main", () => {
  const w = world();
  change(w.work, "README.md", "# main\n");
  git(w.work, "push", "-q", "origin", "main:trunk");
  git(w.forge, "symbolic-ref", "HEAD", "refs/heads/trunk");
  git(w.work, "push", "-q", "origin", ":main");
  const result = run(w, checkout(w), {
    SNAPSHOT_MODE: "daily",
    SNAPSHOT_DATE: "2026-12-01",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not fetch main from the forge/);
  assert.equal(pushes(w).length, 0, "GitHub received a push");
});

test("a daily retry on a later day records the snapshot GitHub already holds and makes no new commit", () => {
  const w = world();
  const head = change(w.work, "README.md", "# one\n");

  // The public push succeeds, and the forge refuses the record.
  refuse(w.forge, true);
  const failed = run(w, checkout(w), {
    SNAPSHOT_MODE: "daily",
    SNAPSHOT_DATE: "2026-12-01",
  });
  refuse(w.forge, false);
  assert.equal(failed.status, 1);
  const published = git(w.github, "rev-parse", "main");
  assert.equal(message(w.github, published), "Snapshot 2026-12-01");
  assert.equal(
    maybe(w.forge, "rev-parse", "--verify", "--quiet", "refs/snapshots/main"),
    undefined,
  );
  const before = pushes(w).length;

  const retry = run(w, checkout(w), {
    SNAPSHOT_MODE: "daily",
    SNAPSHOT_DATE: "2026-12-02",
  });
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(retry.outputs.pushed, "false");
  assert.equal(retry.outputs.snapshot, published);
  assert.equal(pushes(w).length, before, "GitHub received a push");
  assert.equal(git(w.github, "rev-parse", "main"), published);
  assert.equal(
    git(w.forge, "rev-parse", "refs/snapshots/main^{commit}"),
    published,
  );
  assert.match(
    git(w.forge, "cat-file", "-p", "refs/snapshots/main"),
    new RegExp(`^forge-commit ${head}$`, "m"),
  );

  // The next change chains on the recovered snapshot.
  change(w.work, "README.md", "# two\n");
  const next = run(w, checkout(w), {
    SNAPSHOT_MODE: "daily",
    SNAPSHOT_DATE: "2026-12-03",
  });
  assert.equal(next.status, 0, next.stderr);
  assert.equal(git(w.github, "rev-parse", "main^"), published);
});

test("a daily retry after the forge's main changed records the published snapshot and builds on top of it", () => {
  const w = world();
  const first = change(w.work, "README.md", "# one\n");

  // The public push succeeds, and the forge refuses the record.
  refuse(w.forge, true);
  const failed = run(w, checkout(w), {
    SNAPSHOT_MODE: "daily",
    SNAPSHOT_DATE: "2026-12-01",
  });
  refuse(w.forge, false);
  assert.equal(failed.status, 1);
  const published = git(w.github, "rev-parse", "main");
  assert.equal(
    maybe(w.forge, "rev-parse", "--verify", "--quiet", "refs/snapshots/main"),
    undefined,
  );

  // The forge's main changes before the retry, and GitHub refuses the retry's push.
  const second = change(w.work, "README.md", "# two\n");
  refuse(w.github, true);
  const refused = run(w, checkout(w), {
    SNAPSHOT_MODE: "daily",
    SNAPSHOT_DATE: "2026-12-02",
  });
  refuse(w.github, false);
  assert.equal(refused.status, 1);
  // The published snapshot is recorded before the new snapshot is pushed.
  assert.equal(
    git(w.forge, "rev-parse", "refs/snapshots/main^{commit}"),
    published,
  );
  assert.match(
    git(w.forge, "cat-file", "-p", "refs/snapshots/main"),
    new RegExp(`^forge-commit ${first}$`, "m"),
  );

  const retry = run(w, checkout(w), {
    SNAPSHOT_MODE: "daily",
    SNAPSHOT_DATE: "2026-12-02",
  });
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(retry.outputs.pushed, "true");
  const chain = git(w.github, "rev-list", "--reverse", "main").split("\n");
  assert.deepEqual(chain, [published, retry.outputs.snapshot]);
  assert.deepEqual(
    chain.map((commit) => message(w.github, commit)),
    ["Snapshot 2026-12-01", "Snapshot 2026-12-02"],
  );
  assert.equal(
    git(w.github, "rev-parse", "main^{tree}"),
    git(w.forge, "rev-parse", `${second}^{tree}`),
  );
  assert.equal(
    git(w.forge, "rev-parse", "refs/snapshots/main^{commit}"),
    retry.outputs.snapshot,
  );
  assert.match(
    git(w.forge, "cat-file", "-p", "refs/snapshots/main"),
    new RegExp(`^forge-commit ${second}$`, "m"),
  );
});

test("a release retry after a later tag rebuilds the published snapshot, and the later release chains on it", () => {
  const w = world();
  change(w.work, "README.md", "# one\n");
  release(w.work, "v1.0.0");

  // The public push succeeds, and the forge refuses the record.
  refuse(w.forge, true);
  const failed = run(w, checkout(w), { SNAPSHOT_TAG: "v1.0.0" });
  refuse(w.forge, false);
  assert.equal(failed.status, 1);
  const published = git(w.github, "rev-parse", "main");

  // A later release cannot chain on an unrecorded snapshot.
  change(w.work, "README.md", "# two\n");
  release(w.work, "v1.1.0");
  const early = run(w, checkout(w), { SNAPSHOT_TAG: "v1.1.0" });
  assert.equal(early.status, 1);
  assert.match(
    early.stderr,
    /v1\.0\.0, the release before v1\.1\.0, has no snapshot/,
  );

  // The retry rebuilds the same commit, pushes nothing and records it.
  const retry = run(w, checkout(w), { SNAPSHOT_TAG: "v1.0.0" });
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(retry.outputs.snapshot, published);
  assert.equal(retry.outputs.pushed, "false");
  assert.equal(
    git(w.forge, "rev-parse", "refs/snapshots/v1.0.0^{commit}"),
    published,
  );

  const next = run(w, checkout(w), { SNAPSHOT_TAG: "v1.1.0" });
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(git(w.github, "rev-list", "--reverse", "main").split("\n"), [
    published,
    next.outputs.snapshot,
  ]);
});

test("a backfill lists the other GitHub refs before writing and deletes them only with force and approval", () => {
  const w = world();
  change(w.work, "README.md", "# one\n");
  release(w.work, "v1.0.0");
  git(w.work, "tag", "latest");
  git(w.work, "tag", "v-old");
  // GitHub carries the mirrored history, an archive branch, a working branch and stray tags.
  git(
    w.work,
    "push",
    "-q",
    w.github,
    "main",
    "main:archive/2025-01-01",
    "main:fix/thing",
    "--tags",
  );
  const others = [
    "refs/heads/archive/2025-01-01",
    "refs/heads/fix/thing",
    "refs/tags/latest",
    "refs/tags/v-old",
  ];
  const listed = (summary) =>
    others.every((ref) => summary.includes(`\`${ref}\``));

  // The inventory reaches the summary even when GitHub refuses the push.
  refuse(w.github, true);
  const refused = run(w, checkout(w), {
    SNAPSHOT_MODE: "backfill",
    SNAPSHOT_FORCE: "true",
  });
  refuse(w.github, false);
  assert.equal(refused.status, 1);
  assert.ok(listed(refused.summary), refused.summary);
  assert.ok(!refused.summary.includes("`refs/heads/main`"));
  assert.ok(!refused.summary.includes("`refs/tags/v1.0.0`"));

  // Approval without force deletes nothing and pushes nothing.
  const mirrored = refsOf(w.github);
  const unforced = run(w, checkout(w), {
    SNAPSHOT_MODE: "backfill",
    SNAPSHOT_DELETE_OTHER_REFS: "true",
  });
  assert.equal(unforced.status, 1);
  assert.match(unforced.stderr, /only together with force/);
  assert.ok(listed(unforced.summary));
  assert.equal(refsOf(w.github), mirrored);

  // The default replaces main and the tags, keeps the other refs and says they remain.
  const kept = run(w, checkout(w), {
    SNAPSHOT_MODE: "backfill",
    SNAPSHOT_FORCE: "true",
  });
  assert.equal(kept.status, 0, kept.stderr);
  assert.ok(listed(kept.summary));
  assert.match(kept.summary, /still expose the forge's history/);
  assert.match(kept.stdout, /warning: these 4 ref\(s\) still expose/);
  assert.equal(message(w.github, "main"), "Release v1.0.0");
  for (const ref of others)
    assert.ok(
      maybe(w.github, "rev-parse", "--verify", "--quiet", ref),
      `${ref} was deleted`,
    );

  // Approval with force deletes them after the chain is in place.
  const deleted = run(w, checkout(w), {
    SNAPSHOT_MODE: "backfill",
    SNAPSHOT_FORCE: "true",
    SNAPSHOT_DELETE_OTHER_REFS: "true",
  });
  assert.equal(deleted.status, 0, deleted.stderr);
  assert.equal(deleted.outputs.pushed, "true");
  assert.match(deleted.summary, /This run deletes them/);
  const left = refsOf(w.github)
    .split("\n")
    .map((line) => line.split(" ")[0])
    .sort();
  assert.deepEqual(left, ["refs/heads/main", "refs/tags/v1.0.0"]);

  // Nothing is left to list.
  const clean = run(w, checkout(w), {
    SNAPSHOT_MODE: "backfill",
    SNAPSHOT_FORCE: "true",
    SNAPSHOT_DELETE_OTHER_REFS: "true",
  });
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.summary, /holds no branch other than `main`/);
  assert.equal(clean.outputs.pushed, "false");
});
