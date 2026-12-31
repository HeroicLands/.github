/*
 * This file is part of HeroicLands.
 * Copyright (c) 2024-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Runs the publish-only guard against its fixtures. Each fixture is checked
 * as a repository's `release.yml` under `fixtures/allow.json`.
 *
 * @module
 */

import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { parse } from "yaml";
import { checkPublishOnly, commandLines } from "./github-publish-only.mjs";

const FIXTURES = join(import.meta.dirname, "fixtures");
const SCRIPT = join(import.meta.dirname, "github-publish-only.mjs");
const allow = () =>
  JSON.parse(readFileSync(join(FIXTURES, "allow.json"), "utf8"));
const workflow = (name) => parse(readFileSync(join(FIXTURES, name), "utf8"));
const fixture = (name) =>
  checkPublishOnly([{ name: "release.yml", parsed: workflow(name) }], allow());

test("a workflow that only publishes passes", () => {
  assert.deepEqual(fixture("publish-only.yml"), []);
});

test("a test job fails", () => {
  const findings = fixture("test-job.yml");
  assert.ok(
    findings.includes(
      `release.yml: the jobs ["publish","test"] differ from the allowlist's ["publish"]`,
    ),
  );
  assert.ok(
    findings.includes(
      `release.yml job test: the name "test" reads as a check ("test")`,
    ),
  );
});

test("a pull_request trigger fails", () => {
  assert.ok(
    fixture("pull-request.yml").includes(
      `release.yml: the trigger "pull_request" is not allowed; a GitHub workflow runs on a tag push or by hand`,
    ),
  );
});

test("a push to a branch fails", () => {
  assert.ok(
    fixture("branch-push.yml").includes(
      "release.yml: the push trigger must name tags and nothing else",
    ),
  );
});

test("an action the allowlist does not name fails", () => {
  assert.deepEqual(fixture("disallowed-action.yml"), [
    `release.yml job publish step 1: uses "actions/cache", which is not an allowed publish action`,
  ]);
});

test("a command the allowlist does not name fails", () => {
  assert.deepEqual(fixture("disallowed-command.yml"), [
    `release.yml job publish step 5: "npm pack" is not an allowed publish command`,
  ]);
});

test("an npm script the allowlist does not name fails", () => {
  assert.ok(
    fixture("npm-run-script.yml").includes(
      `release.yml job publish step 5: "npm run build" runs the npm script "build", which is not a publish script`,
    ),
  );
});

test("a test command fails", () => {
  assert.ok(
    fixture("test-command.yml").includes(
      `release.yml job publish step 5: "npm test" contains "test", which no GitHub workflow runs`,
    ),
  );
  assert.ok(
    fixture("test-in-command.yml").includes(
      `release.yml job publish step 5: "npm ci && npx vitest run" contains "npx", which no GitHub workflow runs`,
    ),
  );
});

test("an allowlist that lets a test through is refused", () => {
  const loosened = { ...allow(), commands: [...allow().commands, "npm test"] };
  assert.deepEqual(
    checkPublishOnly(
      [{ name: "release.yml", parsed: workflow("test-command.yml") }],
      loosened,
    ),
    [`the allowlist lists the command "npm test", which reads as a check`],
  );
});

test("a workflow file the allowlist does not name fails", () => {
  const parsed = workflow("publish-only.yml");
  assert.deepEqual(
    checkPublishOnly(
      [
        { name: "release.yml", parsed },
        { name: "ci.yml", parsed },
      ],
      allow(),
    ),
    ["ci.yml: the allowlist does not name this workflow"],
  );
});

test("continuation lines join and comments drop", () => {
  assert.deepEqual(
    commandLines("# note\nnode a.mjs \\\n    --flag\n\nnpm ci\n"),
    ["node a.mjs --flag", "npm ci"],
  );
});

/** Runs the script in a generated checkout and returns its exit status and stderr. */
function runIn(files) {
  const dir = mkdtempSync(join(tmpdir(), "publish-only-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    const run = spawnSync(process.execPath, [SCRIPT], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env },
    });
    return { status: run.status, stderr: run.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a checkout with no GitHub workflows and no allowlist passes", () => {
  assert.equal(runIn({ "README.md": "x\n" }).status, 0);
});

test("a GitHub workflow with no allowlist fails", () => {
  const run = runIn({
    ".github/workflows/release.yml": readFileSync(
      join(FIXTURES, "publish-only.yml"),
      "utf8",
    ),
  });
  assert.equal(run.status, 1);
  assert.match(
    run.stderr,
    /release\.yml: the allowlist does not name this workflow/,
  );
});

test("a checkout whose workflow matches its allowlist passes, and a test job fails it", () => {
  const files = {
    ".gitea/github-publish-only.json": readFileSync(
      join(FIXTURES, "allow.json"),
      "utf8",
    ),
    ".github/workflows/release.yml": readFileSync(
      join(FIXTURES, "publish-only.yml"),
      "utf8",
    ),
  };
  assert.equal(runIn(files).status, 0);
  files[".github/workflows/release.yml"] = readFileSync(
    join(FIXTURES, "test-job.yml"),
    "utf8",
  );
  assert.equal(runIn(files).status, 1);
});
