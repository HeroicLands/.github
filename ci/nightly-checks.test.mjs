/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Holds what the nightly-checks workflow promises its callers: its inputs and
 * their defaults, the two secrets it takes by name and where each goes, its
 * actions pinned by SHA, a runner label the caller chooses, read-only
 * permissions, and a report that runs whatever the checks did. It also holds
 * the caller in `docs/nightly-checks.md` to the three triggers and the
 * `ci/slow` label, and the report-check caller to its kind and assignee.
 *
 * Needs `yaml`: `npm ci --prefix ci`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const source = read(".gitea/workflows/nightly-checks.yml");
const workflow = parse(source);
const job = workflow.jobs.checks;
const step = (name) => {
    const found = job.steps.filter((s) => s.name === name);
    assert.equal(found.length, 1, `exactly one step is named "${name}"`);
    return found[0];
};
const code = source
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

test("the workflow is only called, and takes the inputs a caller writes", () => {
    assert.deepEqual(Object.keys(workflow.on), ["workflow_call"]);
    const inputs = workflow.on.workflow_call.inputs;
    assert.deepEqual(Object.keys(inputs).sort(), [
        "checks",
        "fetch-depth",
        "node-version",
        "report",
        "report-assignee",
        "retry",
        "runs-on",
        "setup",
        "timeout-minutes",
    ]);
    assert.deepEqual(inputs.checks, { ...inputs.checks, required: true, type: "string" });
    const defaults = Object.fromEntries(
        Object.entries(inputs).map(([name, spec]) => [name, [spec.type, spec.default]]),
    );
    assert.deepEqual(defaults, {
        checks: ["string", undefined],
        setup: ["string", ""],
        "node-version": ["string", "${{ vars.CI_NODE_VERSION || '24' }}"],
        "runs-on": ["string", "nightly"],
        retry: ["number", 1],
        "timeout-minutes": ["number", 240],
        "fetch-depth": ["number", 1],
        report: ["boolean", true],
        "report-assignee": ["string", ""],
    });
});

test("the secrets are two, named, optional, and each goes to one step", () => {
    const secrets = workflow.on.workflow_call.secrets;
    assert.deepEqual(Object.keys(secrets).sort(), [
        "PACKAGE_BUILD_GITHUB_API_TOKEN",
        "RELEASE_BOT_TOKEN",
    ]);
    for (const spec of Object.values(secrets)) assert.equal(spec.required, false);
    assert.ok(!/secrets:\s*inherit/.test(code), "secrets: inherit is never used");
    const uses = [...code.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]).sort();
    assert.deepEqual(
        uses,
        ["PACKAGE_BUILD_GITHUB_API_TOKEN", "RELEASE_BOT_TOKEN"],
        "each secret is used once",
    );
    assert.equal(step("Report the nightly checks").with.token, "${{ secrets.RELEASE_BOT_TOKEN }}");
    assert.equal(
        step("Run the nightly checks").with["api-token"],
        "${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}",
    );
    for (const s of job.steps)
        assert.equal(
            s.env?.RELEASE_BOT_TOKEN,
            undefined,
            `${s.name} puts the issue token in its environment`,
        );
});

test("every action is pinned: third-party ones by SHA, shared ones to main or a SHA", () => {
    const refs = [...code.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map((m) => m[1]);
    assert.ok(refs.length >= 4);
    for (const ref of refs) {
        if (ref.startsWith("HeroicLands/")) {
            assert.match(
                ref,
                /^HeroicLands\/\.github\/actions\/nightly-(checks|report)@(?:main|[a-f0-9]{40})$/,
                ref,
            );
        } else {
            assert.match(ref, /^[\w.-]+\/[\w.-]+@[a-f0-9]{40}$/, `${ref} is not pinned by SHA`);
        }
    }
});

test("the runner label is the caller's input, and the job reads only the repository", () => {
    assert.deepEqual(Object.keys(workflow.jobs), ["checks"]);
    assert.equal(job["runs-on"], "${{ inputs.runs-on }}");
    assert.equal(job["timeout-minutes"], "${{ inputs.timeout-minutes }}");
    assert.deepEqual(job.permissions, { contents: "read" });
    assert.equal(job.if, "${{ github.server_url != 'https://github.com' }}");
    for (const [, body] of code.matchAll(/\$\{\{([^}]*)\}\}/g)) {
        if (/server_url|api_url/.test(body)) {
            assert.equal(
                body.trim(),
                "github.server_url != 'https://github.com'",
                "no link is built from the server URL",
            );
        }
    }
});

test("the report and the verdict run whatever the checks did, in that order", () => {
    const names = job.steps.map((s) => s.name);
    assert.deepEqual(names, [
        "Checkout",
        "Setup Node",
        "Run the nightly checks",
        "Report the nightly checks",
        "Fail when a check failed",
    ]);
    const run = step("Run the nightly checks");
    assert.equal(run.id, "run");
    assert.equal(run.if, undefined);
    assert.equal(step("Report the nightly checks").if, "${{ !cancelled() }}");
    assert.equal(
        step("Report the nightly checks").with.results,
        "${{ steps.run.outputs.results }}",
    );
    assert.equal(
        step("Report the nightly checks").with["report-assignee"],
        "${{ inputs.report-assignee }}",
    );
    const verdict = step("Fail when a check failed");
    assert.equal(verdict.if, "${{ !cancelled() }}");
    assert.equal(verdict.env.FAILED, "${{ steps.run.outputs.failed }}");
    assert.match(verdict.run, /if \[ "\$FAILED" != false \]; then[\s\S]*exit 1/);
    assert.equal(step("Checkout").with["fetch-depth"], "${{ inputs.fetch-depth }}");
    assert.equal(
        step("Setup Node").with["node-version"],
        "${{ inputs.node-version || vars.CI_NODE_VERSION || '24' }}",
    );
});

test("every input the workflow passes to an action is one the action declares", () => {
    for (const name of ["Run the nightly checks", "Report the nightly checks"]) {
        const s = step(name);
        const dir = s.uses.match(/actions\/([a-z-]+)@/)[1];
        const action = parse(read(`actions/${dir}/action.yml`));
        for (const key of Object.keys(s.with))
            assert.ok(key in action.inputs, `${dir} declares no input ${key}`);
        for (const [, output] of source.matchAll(/steps\.run\.outputs\.([a-z-]+)/g)) {
            if (dir === "nightly-checks")
                assert.ok(output in action.outputs, `${dir} declares no output ${output}`);
        }
    }
});

test("the reporter reads back the step that runs the checks by its name", async () => {
    const { RUN_STEP } = await import("../actions/nightly-report/nightly-report.mjs");
    assert.equal(RUN_STEP, step("Run the nightly checks").name);
});

test("the documented caller runs on a schedule, by hand, and on a ci/slow pull request", () => {
    const docs = read("docs/nightly-checks.md");
    const block = docs.match(/## A caller with two checks[\s\S]*?```yaml\n([\s\S]*?)```/)[1];
    assert.ok(block.trim().split("\n").length <= 30, "the caller stays short");
    const caller = parse(block);
    assert.match(
        caller.on.schedule[0].cron,
        /^\d{1,2} (8|9) \* \* \*$/,
        "the start falls between 08:00 and 10:00 UTC",
    );
    assert.ok("workflow_dispatch" in caller.on);
    assert.deepEqual(caller.on.pull_request.types, ["labeled", "synchronize"]);
    assert.deepEqual(caller.permissions, { contents: "read" });
    const [nightly] = Object.values(caller.jobs);
    assert.match(nightly.uses, /^HeroicLands\/\.github\/\.gitea\/workflows\/nightly-checks\.yml@/);
    assert.match(
        nightly.if,
        /github\.event_name != 'pull_request' \|\|\s+contains\(github\.event\.pull_request\.labels\.\*\.name, 'ci\/slow'\)/,
    );
    assert.deepEqual(nightly.secrets, { RELEASE_BOT_TOKEN: "${{ secrets.RELEASE_BOT_TOKEN }}" });
    const checks = JSON.parse(nightly.with.checks);
    assert.equal(checks.length, 2);
});

test("every documented checks list is valid JSON the runner accepts", async () => {
    const { parseChecks } = await import("../actions/nightly-checks/run-checks.mjs");
    const docs = read("docs/nightly-checks.md");
    const blocks = [...docs.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => parse(m[1]));
    const lists = blocks.map((b) =>
        b.jobs ? Object.values(b.jobs)[0].with.checks : b.with.checks,
    );
    assert.equal(lists.length, 5);
    for (const list of lists) assert.ok(parseChecks(list).length >= 1);
});

test("the documented report-check caller passes a report check and an assignee", async () => {
    const { parseChecks } = await import("../actions/nightly-checks/run-checks.mjs");
    const docs = read("docs/nightly-checks.md");
    const block = docs.match(/## Report checks[\s\S]*?```yaml\n([\s\S]*?)```/)[1];
    const { with: inputs } = parse(block);
    const kinds = parseChecks(inputs.checks).map((check) => check.kind);
    assert.ok(kinds.includes("report"));
    assert.ok(kinds.includes("gate"));
    assert.equal(typeof inputs["report-assignee"], "string");
});

test("the labels the reporter files with and the ci/slow label are in the registry", async () => {
    const { LABELS } = await import("../actions/nightly-report/nightly-report.mjs");
    const { REPORT_LABELS } = await import("../actions/nightly-report/standing-report.mjs");
    const names = parse(read("labels.yml")).map((label) => label.name);
    for (const name of [...LABELS, ...REPORT_LABELS, "ci/slow"])
        assert.ok(names.includes(name), `labels.yml has no ${name}`);
});
