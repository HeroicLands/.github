/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Holds what the nightly-preview workflow promises its callers: the package
 * and the optional CDN set as inputs, the three secrets it takes by name and the
 * step each reaches, its actions pinned by SHA, a build on the `nightly` label
 * behind the deploy gate and `main` that builds pages and, with a set, the
 * website pictures, and a publish that waits for a successful build, shares the
 * internal publisher's runner and concurrency group, and stages and validates
 * both trees before it holds a credential. It also holds the caller in
 * `docs/nightly-preview.md` to a schedule inside the nightly window.
 *
 * Needs `yaml`: `npm ci --prefix ci`.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const source = read(".gitea/workflows/nightly-preview.yml");
const workflow = parse(source);
const code = source
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
const step = (job, name) => {
    const found = workflow.jobs[job].steps.filter((s) => s.name === name);
    assert.equal(found.length, 1, `exactly one step of ${job} is named "${name}"`);
    return found[0];
};
const flat = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

test("the workflow is only called, and takes the package and an optional CDN set", () => {
    assert.deepEqual(Object.keys(workflow.on), ["workflow_call"]);
    const inputs = workflow.on.workflow_call.inputs;
    assert.deepEqual(Object.keys(inputs), ["package", "cdn-set", "cdn-set-name"]);
    assert.equal(inputs.package.required, true);
    assert.equal(inputs.package.type, "string");
    for (const name of ["cdn-set", "cdn-set-name"]) {
        assert.equal(inputs[name].required, false);
        assert.equal(inputs[name].default, "");
        assert.equal(inputs[name].type, "string");
    }
});

test("the secrets are three, named, and each reaches only its own step", () => {
    const secrets = workflow.on.workflow_call.secrets;
    assert.deepEqual(Object.keys(secrets).sort(), [
        "PACKAGE_BUILD_GITHUB_API_TOKEN",
        "PREVIEW_SSH_PRIVATE_KEY",
        "RELEASE_BOT_TOKEN",
    ]);
    assert.equal(secrets.PREVIEW_SSH_PRIVATE_KEY.required, true);
    assert.equal(secrets.RELEASE_BOT_TOKEN.required, false);
    assert.equal(secrets.PACKAGE_BUILD_GITHUB_API_TOKEN.required, false);
    assert.ok(!/secrets:\s*inherit/.test(code), "secrets: inherit is never used");
    const uses = [...code.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]).sort();
    assert.deepEqual(uses, [
        "PACKAGE_BUILD_GITHUB_API_TOKEN",
        "PREVIEW_SSH_PRIVATE_KEY",
        "RELEASE_BOT_TOKEN",
    ]);
    assert.equal(
        step("build", "Run the nightly checks").with["api-token"],
        "${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}",
    );
    assert.equal(
        step("build", "Report the nightly checks").with.token,
        "${{ secrets.RELEASE_BOT_TOKEN }}",
    );
    assert.equal(
        step("publish", "Publish the site").env.PREVIEW_SSH_PRIVATE_KEY,
        "${{ secrets.PREVIEW_SSH_PRIVATE_KEY }}",
    );
});

test("every action is pinned: third-party ones by SHA, shared ones to main or a SHA", () => {
    const refs = [...code.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map((m) => m[1]);
    assert.ok(refs.length >= 8);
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

test("the build runs on the nightly label, behind the deploy gate, on main only", () => {
    assert.deepEqual(Object.keys(workflow.jobs), ["build", "publish"]);
    const build = workflow.jobs.build;
    assert.equal(
        flat(build.if),
        "${{ github.server_url != 'https://github.com' && vars.HL_DEPLOY_ENABLED == 'true' && github.ref == 'refs/heads/main' }}",
    );
    assert.equal(build["runs-on"], "nightly");
    assert.deepEqual(build.permissions, { contents: "read" });
    for (const [, body] of code.matchAll(/\$\{\{([^}]*)\}\}/g)) {
        if (/server_url|api_url/.test(body))
            assert.match(body, /github\.server_url != 'https:\/\/github\.com'/, "no link is built from the server URL");
    }
});

/** Run the "Choose the checks" script with `CDN_SET` and return the checks it chose. */
function chosenChecks(cdnSet) {
    const dir = mkdtempSync(path.join(tmpdir(), "nightly-preview-checks-"));
    try {
        const output = path.join(dir, "output");
        const result = spawnSync("bash", ["-e", "-c", step("build", "Choose the checks").run], {
            env: { PATH: process.env.PATH, CDN_SET: cdnSet, GITHUB_OUTPUT: output },
            encoding: "utf8",
        });
        assert.equal(result.status, 0, result.stderr);
        const line = readFileSync(output, "utf8").trim();
        assert.match(line, /^checks=/);
        return line.slice("checks=".length);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

test("the checks build pages, and with a CDN set the website pictures, with the pinned package-build", async () => {
    const { parseChecks } = await import("../actions/nightly-checks/run-checks.mjs");
    const run = step("build", "Run the nightly checks");
    assert.equal(run.id, "run");
    assert.equal(run.with.setup, "npm ci");
    assert.equal(run.with.checks, "${{ steps.checks.outputs.checks }}");
    const choose = step("build", "Choose the checks");
    assert.equal(choose.id, "checks");
    assert.deepEqual(choose.env, { CDN_SET: "${{ inputs.cdn-set }}" });
    const site = {
        name: "Site preview build",
        kind: "gate",
        command:
            "npm run build:deps && node_modules/.bin/package-build site build --root preview.pupluppy.internal",
    };
    const pagesOnly = parseChecks(chosenChecks(""));
    assert.deepEqual(
        pagesOnly.map(({ name, kind, command }) => ({ name, kind, command })),
        [site],
    );
    const both = parseChecks(chosenChecks("alt-art.json"));
    assert.deepEqual(
        both.map(({ name, kind, command }) => ({ name, kind, command })),
        [
            site,
            {
                name: "Website image build",
                kind: "gate",
                command:
                    "node_modules/.bin/package-build website-images --check-environment --check-network && npm run build:deps && node_modules/.bin/package-build website-images --out build/website-images",
            },
        ],
    );
    const minutes = both.reduce((sum, check) => sum + check.timeoutMinutes, 0);
    assert.ok(minutes < workflow.jobs.build["timeout-minutes"], "the checks fit inside the job");
});

test("the build reports whatever the checks did, and saves pages and pictures only when they passed", () => {
    assert.deepEqual(
        workflow.jobs.build.steps.map((s) => s.name),
        [
            "Checkout",
            "Setup Node",
            "Choose the checks",
            "Run the nightly checks",
            "Report the nightly checks",
            "Save pages",
            "Hash the website images",
            "Save website images",
            "Fail when the build failed",
        ],
    );
    const passedWithSet = "${{ steps.run.outputs.failed == 'false' && inputs.cdn-set != '' }}";
    const hash = step("build", "Hash the website images");
    assert.equal(hash.id, "website");
    assert.equal(hash.if, passedWithSet);
    assert.match(hash.run, /zips=\(build\/website-images\/\*\.zip\)/);
    assert.match(hash.run, /-ne 1[\s\S]*exit 1/);
    assert.match(hash.run, /sha256sum/);
    const images = step("build", "Save website images");
    assert.equal(images.if, passedWithSet);
    assert.equal(images.with.path, "build/website-images/");
    assert.equal(images.with["if-no-files-found"], "error");
    assert.deepEqual(workflow.jobs.build.outputs, {
        "website-sha256": "${{ steps.website.outputs.sha256 }}",
    });
    assert.equal(step("build", "Checkout").with["persist-credentials"], false);
    const report = step("build", "Report the nightly checks");
    assert.equal(report.if, "${{ !cancelled() }}");
    assert.equal(report.with.results, "${{ steps.run.outputs.results }}");
    const save = step("build", "Save pages");
    assert.equal(save.if, "${{ steps.run.outputs.failed == 'false' }}");
    assert.equal(save.with.path, "build/site/");
    const verdict = step("build", "Fail when the build failed");
    assert.equal(verdict.if, "${{ !cancelled() }}");
    assert.equal(verdict.env.FAILED, "${{ steps.run.outputs.failed }}");
    assert.match(verdict.run, /if \[ "\$FAILED" != false \]; then[\s\S]*exit 1/);
});

test("the publish waits for the build, shares the internal publisher's lock and stages and validates before credentials", () => {
    const publish = workflow.jobs.publish;
    assert.equal(publish.needs, "build");
    assert.equal(publish.if, undefined, "the publish runs only after a successful build");
    const internal = parse(read(".gitea/workflows/deploy-internal-site.yml")).jobs.deploy;
    assert.equal(publish["runs-on"], internal["runs-on"]);
    assert.equal(publish.concurrency.group, internal.concurrency.group);
    assert.equal(publish.concurrency["cancel-in-progress"], false);
    assert.deepEqual(publish.permissions, { contents: "read" });
    assert.deepEqual(publish.env, {
        PUBLICATION_PACKAGE: "${{ inputs.package }}",
        SOURCE_SHA: "${{ github.sha }}",
        SOURCE_REPOSITORY: "${{ github.repository }}",
        CDN_SET: "${{ inputs.cdn-set }}",
    });
    assert.deepEqual(
        publish.steps.map((s) => s.name),
        [
            "Checkout trusted deployment tools",
            "Setup Node",
            "Download pages",
            "Download website images",
            "Stage the CDN tree before deployment credentials",
            "Inventory and validate the site before deployment credentials",
            "Publish the site",
        ],
    );
    const images = step("publish", "Download website images");
    assert.equal(images.if, "${{ inputs.cdn-set != '' }}");
    assert.equal(images.with.name, step("build", "Save website images").with.name);
    assert.equal(images.with.path, "website");
    const stage = step("publish", "Stage the CDN tree before deployment credentials");
    assert.equal(stage.if, "${{ inputs.cdn-set != '' }}");
    assert.deepEqual(stage.env, {
        WEBSITE_CHECKSUM: "${{ needs.build.outputs.website-sha256 }}",
        CDN_SET_NAME: "${{ inputs.cdn-set-name }}",
    });
    assert.equal(
        stage.run,
        "node trusted-deploy/actions/internal-site-deploy/publish.mjs stage-website publication website",
    );
    assert.equal(
        step("publish", "Download pages").with.name,
        step("build", "Save pages").with.name,
    );
    assert.equal(step("publish", "Download pages").with.path, "publication/site");
    const manifest = step("publish", "Inventory and validate the site before deployment credentials");
    assert.equal(manifest.env, undefined);
    assert.equal(manifest.run, "node trusted-deploy/actions/internal-site-deploy/publish.mjs manifest publication");
    const send = step("publish", "Publish the site");
    assert.equal(send.env.GITEA_TOKEN, "${{ github.token }}");
    assert.equal(send.run, "node trusted-deploy/actions/internal-site-deploy/publish.mjs publish publication");
});

test("every input the workflow passes to an action is one the action declares", () => {
    for (const name of ["Run the nightly checks", "Report the nightly checks"]) {
        const s = step("build", name);
        const dir = s.uses.match(/actions\/([a-z-]+)@/)[1];
        const action = parse(read(`actions/${dir}/action.yml`));
        for (const key of Object.keys(s.with))
            assert.ok(key in action.inputs, `${dir} declares no input ${key}`);
    }
});

test("the reporter reads back the step that runs the build by its name", async () => {
    const { RUN_STEP } = await import("../actions/nightly-report/nightly-report.mjs");
    assert.equal(RUN_STEP, step("build", "Run the nightly checks").name);
});

test("the documented caller runs inside the nightly window and passes its secrets by name", () => {
    const docs = read("docs/nightly-preview.md");
    const block = docs.match(/## A caller[\s\S]*?```yaml\n([\s\S]*?)```/)[1];
    const caller = parse(block);
    assert.deepEqual(Object.keys(caller.on).sort(), ["schedule", "workflow_dispatch"]);
    const [minute, hour] = caller.on.schedule[0].cron.split(" ").map(Number);
    assert.ok(hour >= 8 && (hour < 11 || (hour === 11 && minute === 0)), "the start falls between 08:00 and 11:00 UTC");
    assert.deepEqual(caller.permissions, { contents: "read" });
    const [preview] = Object.values(caller.jobs);
    assert.match(preview.uses, /^HeroicLands\/\.github\/\.gitea\/workflows\/nightly-preview\.yml@/);
    assert.match(preview.with.package, /^[a-z0-9]+$/);
    assert.deepEqual(preview.secrets, {
        PREVIEW_SSH_PRIVATE_KEY: "${{ secrets.PREVIEW_SSH_PRIVATE_KEY }}",
        RELEASE_BOT_TOKEN: "${{ secrets.RELEASE_BOT_TOKEN }}",
        PACKAGE_BUILD_GITHUB_API_TOKEN: "${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}",
    });
});
