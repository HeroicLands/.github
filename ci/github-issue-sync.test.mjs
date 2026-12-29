/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Holds what the GitHub issue sync workflow promises its callers: no
 * repository input, the three secrets passed by name with each handed to one
 * step, the GitHub write token only on the close step, actions pinned, a
 * declared runner label, read-only permissions and one run at a time per
 * repository. It also holds the caller in `docs/github-issue-sync.md` and the
 * source label in the registry.
 *
 * Needs `yaml`: `npm ci --prefix ci`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const source = read(".gitea/workflows/github-issue-sync.yml");
const workflow = parse(source);
const job = workflow.jobs.sync;
const step = (name) => {
    const found = job.steps.filter((s) => s.name === name);
    assert.equal(found.length, 1, `exactly one step is named "${name}"`);
    return found[0];
};
const code = source
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

test("the workflow is only called, and takes no repository", () => {
    assert.deepEqual(Object.keys(workflow.on), ["workflow_call"]);
    const inputs = workflow.on.workflow_call.inputs;
    assert.deepEqual(Object.keys(inputs), ["max-closes"]);
    assert.equal(inputs["max-closes"].default, 25);
    assert.equal(inputs["max-closes"].type, "number");
});

test("each secret is named and goes to one step; only the close step holds the write token", () => {
    const secrets = workflow.on.workflow_call.secrets;
    assert.deepEqual(Object.keys(secrets).sort(), [
        "GH_ISSUES_BOT_TOKEN",
        "PACKAGE_BUILD_GITHUB_API_TOKEN",
        "RELEASE_BOT_TOKEN",
    ]);
    assert.ok(!/secrets:\s*inherit/.test(code), "secrets: inherit is never used");
    const uses = [...code.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]).sort();
    assert.deepEqual(uses, ["GH_ISSUES_BOT_TOKEN", "PACKAGE_BUILD_GITHUB_API_TOKEN", "RELEASE_BOT_TOKEN"]);
    const sync = step("Import GitHub issues to the forge");
    assert.equal(sync.with.token, "${{ secrets.RELEASE_BOT_TOKEN }}");
    assert.equal(sync.with["read-token"], "${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}");
    assert.equal(step("Close GitHub issues").with.token, "${{ secrets.GH_ISSUES_BOT_TOKEN }}");
    for (const s of job.steps) {
        if (s.name !== "Fail when the import failed") assert.equal(s.env, undefined, `${s.name} sets an environment`);
        assert.ok(!/secrets\./.test(s.run ?? ""), `${s.name} names a secret in a shell body`);
    }
});

test("the steps run in order: import, closes, verdict", () => {
    assert.deepEqual(
        job.steps.map((s) => s.name),
        ["Setup Node", "Import GitHub issues to the forge", "Close GitHub issues", "Fail when the import failed"],
    );
    const sync = step("Import GitHub issues to the forge");
    assert.equal(sync.id, "sync");
    assert.equal(sync.if, undefined);
    const state = step("Close GitHub issues");
    assert.match(state.if, /^\$\{\{ !cancelled\(\) && steps\.sync\.outputs\.changes != '' && steps\.sync\.outputs\.changes != '0' \}\}$/);
    assert.equal(state.with.plan, "${{ steps.sync.outputs.plan }}");
    assert.equal(state.with["max-closes"], "${{ inputs.max-closes }}");
    assert.equal(sync.with["max-closes"], "${{ inputs.max-closes }}");
    const verdict = step("Fail when the import failed");
    assert.equal(verdict.if, "${{ !cancelled() }}");
    assert.equal(verdict.env.FAILED, "${{ steps.sync.outputs.failed }}");
    assert.match(verdict.run, /if \[ "\$FAILED" != false \]; then[\s\S]*exit 1/);
});

test("every action is pinned, and every input and output is one the action declares", () => {
    for (const ref of [...code.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map((m) => m[1])) {
        if (ref.startsWith("HeroicLands/"))
            assert.match(ref, /^HeroicLands\/\.github\/actions\/github-issue-(sync|close)@(?:main|[a-f0-9]{40})$/, ref);
        else assert.match(ref, /^[\w.-]+\/[\w.-]+@[a-f0-9]{40}$/, `${ref} is not pinned by SHA`);
    }
    for (const name of ["Import GitHub issues to the forge", "Close GitHub issues"]) {
        const s = step(name);
        const action = parse(read(`actions/${s.uses.match(/actions\/([a-z-]+)@/)[1]}/action.yml`));
        for (const key of Object.keys(s.with)) assert.ok(key in action.inputs, `${name}: no input ${key}`);
    }
    const outputs = parse(read("actions/github-issue-sync/action.yml")).outputs;
    for (const [, output] of source.matchAll(/steps\.sync\.outputs\.([a-z-]+)/g))
        assert.ok(output in outputs, `actions/github-issue-sync declares no output ${output}`);
});

test("the job runs on Gitea, reads only the repository, and never overlaps itself", () => {
    assert.deepEqual(Object.keys(workflow.jobs), ["sync"]);
    assert.equal(job.if, "${{ github.server_url != 'https://github.com' }}");
    assert.equal(job["runs-on"], "light");
    assert.deepEqual(job.permissions, { contents: "read" });
    assert.deepEqual(job.concurrency, { group: "github-issue-sync-${{ github.repository }}", "cancel-in-progress": false });
});

test("the documented caller runs hourly and by hand, and passes the three secrets by name", () => {
    const docs = read("docs/github-issue-sync.md");
    const caller = parse(docs.match(/## The caller[\s\S]*?```yaml\n([\s\S]*?)```/)[1]);
    assert.match(caller.on.schedule[0].cron, /^\d{1,2} \* \* \* \*$/);
    assert.ok("workflow_dispatch" in caller.on);
    assert.deepEqual(caller.permissions, { contents: "read" });
    const [sync] = Object.values(caller.jobs);
    assert.match(sync.uses, /^HeroicLands\/\.github\/\.gitea\/workflows\/github-issue-sync\.yml@/);
    assert.equal(sync.with, undefined, "the caller names no repository");
    assert.deepEqual(sync.secrets, {
        RELEASE_BOT_TOKEN: "${{ secrets.RELEASE_BOT_TOKEN }}",
        PACKAGE_BUILD_GITHUB_API_TOKEN: "${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}",
        GH_ISSUES_BOT_TOKEN: "${{ secrets.GH_ISSUES_BOT_TOKEN }}",
    });
});

test("the source label is in the registry", async () => {
    const { SOURCE_LABEL } = await import("../actions/github-issue-sync/markers.mjs");
    const names = parse(read("labels.yml")).map((label) => label.name);
    assert.ok(names.includes(SOURCE_LABEL), `labels.yml has no ${SOURCE_LABEL}`);
});
