/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * The reusable workflows in `.gitea/workflows/` are the only copies: every check
 * runs on Gitea, and the one GitHub workflow a package carries is its own
 * `release.yml`. These tests hold what each reusable workflow promises its
 * callers: the build contract, a completeness check, an already-released guard,
 * an asset list, its secrets and its gate. Every step that carries a `run:` body
 * is read from the Gitea file, so a renamed, added or removed step fails here
 * rather than going unnoticed.
 *
 * Needs `yaml`: `npm ci --prefix ci`.
 */

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { parse } from "yaml";
// This fixture relies on assetFiles matching the action revision pinned by the workflow.
import { assetFiles } from "../actions/github-release/github-release.mjs";

const root = new URL("../", import.meta.url);
const text = (forge, file) => readFileSync(new URL(`${forge}/workflows/${file}`, root), "utf8");
const load = (forge, file) => parse(text(forge, file));

/** Labels a Gitea job may ask for: those the build host and its runners serve. */
const GITEA_LABELS = new Set(["ubuntu-latest", "ubuntu-vm", "x86", "linux", "light", "lint", "e2e", "book", "nightly"]);

/** Fails when a `runs-on` is neither a declared label nor an input the caller chooses. */
function assertLabel(label) {
    // A label the caller chooses through an input is not a name to check.
    if (/^\$\{\{\s*inputs\.[A-Za-z0-9_-]+(\s*\|\|\s*'[a-z-]+')?\s*\}\}$/.test(label)) return;
    assert.ok(GITEA_LABELS.has(label), `runs-on: ${label} is not a declared runner label`);
}

const GITEA = ".gitea";
const HOST = "'https://github.com'";

/** The commit every shared action is pinned to. */
const PIN = "5c79157703adb4e5b88d13d8e75cad0a821b0f20";

/** The expression of a job `if`, without its `${{ }}` wrapper or surplus whitespace. */
const expression = (value) =>
    String(value ?? "")
        .replace(/^\s*\$\{\{/, "")
        .replace(/\}\}\s*$/, "")
        .replace(/\s+/g, " ")
        .trim();

/** The steps of a workflow's only job, keyed by name. Duplicate names fail. */
function stepsByName(workflow, job) {
    const steps = [].concat(job).flatMap((name) => workflow.jobs[name].steps);
    const named = new Map();
    for (const step of steps) {
        assert.ok(step.name, `a step in job ${job} has no name`);
        assert.ok(!named.has(step.name), `two steps in job ${job} are named "${step.name}"`);
        named.set(step.name, step);
    }
    return named;
}

/** The Gitea decide step minus the block that resumes a release whose tag already names HEAD. */
const withoutResume = (run) => run.replace(/^[ \t]*# RESUME-BEGIN\n[\s\S]*?^[ \t]*# RESUME-END\n\n/m, "");

const reusable = {
    "release-foundry-package.yml": {
        // The jobs the workflow splits into; the gate sits on the first, and
        // `book` is a separate job that depends on nothing here.
        giteaJobs: ["decide", "release"],
        giteaExtraJobs: ["book", "website"],
        giteaGate: `github.server_url != ${HOST} && vars.HL_RELEASE_ENABLED == 'true'`,
        secrets: ["RELEASE_BOT_TOKEN", "GH_RELEASE_TOKEN", "PACKAGE_BUILD_GITHUB_API_TOKEN"],
    },
    "deploy-package-site.yml": {
        giteaJobs: ["deploy"],
        giteaExtraJobs: [],
        giteaGate: `github.server_url != ${HOST} && vars.HL_DEPLOY_ENABLED == 'true'`,
        secrets: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "PACKAGE_BUILD_GITHUB_API_TOKEN"],
    },
};

for (const [file, spec] of Object.entries(reusable)) {
    const gitea = load(GITEA, file);

    test(`${file}: the secrets the Gitea copy declares are exactly the ones it is passed`, () => {
        const declared = Object.keys(gitea.on.workflow_call.secrets ?? {}).sort();
        assert.deepEqual(declared, [...spec.secrets].sort());
        const used = new Set([...text(GITEA, file).matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]));
        for (const name of used) assert.ok(declared.includes(name), `secrets.${name} is used but not declared`);
    });

    test(`${file}: every job carries its enabling gate or depends on the one that does`, () => {
        assert.deepEqual(
            Object.keys(gitea.jobs).filter((name) => !spec.giteaExtraJobs.includes(name)),
            spec.giteaJobs,
            "the workflow's jobs differ from the declared split",
        );
        // The gate sits on the first job. A later job of the split depends on
        // it and carries no gate of its own, so it never runs without it.
        for (const [name, job] of Object.entries(gitea.jobs)) {
            if (name === spec.giteaJobs[0]) {
                assert.equal(expression(job.if), spec.giteaGate, `Gitea job ${name} has the wrong gate`);
            } else {
                assert.ok(
                    [].concat(job.needs).includes(spec.giteaJobs[0]),
                    `Gitea job ${name} does not depend on ${spec.giteaJobs[0]}, which carries the gate`,
                );
            }
        }
    });

    test(`${file}: the workflow builds no link from the server URL and holds no GitHub-only machinery`, () => {
        const source = text(GITEA, file);
        const code = source
            .split("\n")
            .filter((line) => !/^\s*#/.test(line))
            .join("\n");
        for (const [, body] of code.matchAll(/\$\{\{([^}]*)\}\}/g)) {
            if (/server_url|api_url|GITHUB_SERVER_URL/.test(body)) {
                assert.equal(expression(body), spec.giteaGate, `an expression uses the server URL: ${body.trim()}`);
            }
        }
        for (const banned of ["RELEASE_APP", "changesets/action", "softprops", "create-github-app-token", "secrets: inherit"]) {
            assert.ok(!code.includes(banned), `${file} mentions ${banned}`);
        }
        for (const [, ref] of code.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)) {
            assert.ok(!/^https?:/.test(ref), `uses: ${ref} names a host; use the bare owner/repo form`);
            if (ref.startsWith("HeroicLands/")) {
                assert.match(ref, /^HeroicLands\/\.github\/actions\/[a-z-]+@(?:main|[a-f0-9]{40})$/, `unexpected shared action reference ${ref}`);
            }
        }
    });
}

test("release: the script names, the asset guard and the release asset list", () => {
    const file = "release-foundry-package.yml";
    const b = stepsByName(load(GITEA, file), ["decide", "release"]);

    assert.equal(b.get("Build the package").run, "npm run ${{ inputs.build-script }}");
    // With the books built elsewhere the package script is told to leave them
    // out; without them it is the script as written.
    const packaging = b.get("Package the release");
    assert.match(packaging.run, /args\+=\(--no-pdf\)/);
    assert.match(packaging.run, /args\+=\(--no-website-images\)/);
    assert.match(packaging.run, /^\s*npm run build:pack-release$/m);

    const files = (value) => value.split("\n").map((line) => line.trim()).filter(Boolean);
    assert.deepEqual(files(b.get("Create GitHub Release").with.files), [
        "build/dist/${{ inputs.package-kind }}.zip",
        "build/dist/${{ inputs.package-kind }}.json",
        "build/dist/*.jsonl",
        "${{ steps.assets.outputs.checksum }}",
        "build/dist/icons.zip",
        "build/dist/images.zip",
        "${{ steps.assets.outputs.website }}",
        "${{ steps.assets.outputs.website_checksum }}",
        "build/dist/*.info",
        "build/dist/dir",
        "${{ steps.books.outputs.files }}",
    ]);
    assert.equal(b.get("The assets exist").id, "assets");
    assert.equal(b.get("Create GitHub Release").uses, "HeroicLands/.github/actions/github-release@" + PIN);
});

test("release: the caller chooses how the tag reaches GitHub, and mirrored stays the default", () => {
    const workflow = load(GITEA, "release-foundry-package.yml");
    const input = workflow.on.workflow_call.inputs["github-release-mode"];
    assert.deepEqual(input, { ...input, required: false, default: "mirrored", type: "string" });
    const step = stepsByName(workflow, "release").get("Create GitHub Release");
    assert.equal(step.with["target-mode"], "${{ inputs.github-release-mode }}");
    assert.equal(step.with["wait-seconds"], "${{ inputs.github-release-mode == 'snapshot' && '1800' || '900' }}");
    assert.equal(step.with["public-target-sha"], undefined);
});

test("release: optional Info files travel with the existing assets", () => {
    const workflow = load(GITEA, "release-foundry-package.yml");
    const job = workflow.jobs.release;
    assert.equal(job["runs-on"], "ubuntu-latest");
    const steps = stepsByName(workflow, "release");
    assert.ok(
        job.steps.indexOf(steps.get("Build the package")) <
            job.steps.indexOf(steps.get("Package the release")),
    );
    const dir = mkdtempSync(join(tmpdir(), "release-info-"));
    try {
        const dist = join(dir, "build/dist");
        mkdirSync(dist, { recursive: true });
        const put = (name) => writeFileSync(join(dist, name), name);
        const existing = [
            "module.zip",
            "module.json",
            "content.jsonl",
            "content.jsonl.sha256",
            "icons.zip",
            "images.zip",
            "book.pdf",
        ];
        for (const name of [...existing, "manual.texi", "report.txt"]) put(name);
        const patterns = steps
            .get("Create GitHub Release")
            .with.files.replaceAll("${{ inputs.package-kind }}", "module")
            .replace(
                "${{ steps.assets.outputs.checksum }}",
                "build/dist/content.jsonl.sha256",
            )
            .replace("${{ steps.books.outputs.files }}", "build/dist/book.pdf")
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => join(dir, line))
            .join("\n");
        const names = () =>
            assetFiles(patterns)
                .map((asset) => asset.name)
                .sort();
        assert.deepEqual(names(), [...existing].sort());
        put("manual.info");
        put("dir");
        assert.deepEqual(names(), [...existing, "manual.info", "dir"].sort());
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("release: declared Info assets are listed and required before publication", () => {
    const steps = stepsByName(
        load(GITEA, "release-foundry-package.yml"),
        "release",
    );
    const dir = mkdtempSync(join(tmpdir(), "release-info-guard-"));
    try {
        const moduleDir = join(dir, "node_modules/@heroiclands/package-build");
        const dist = join(dir, "build/dist");
        const bin = join(dir, "bin");
        mkdirSync(moduleDir, { recursive: true });
        mkdirSync(dist, { recursive: true });
        mkdirSync(bin, { recursive: true });
        writeFileSync(
            join(moduleDir, "package.json"),
            JSON.stringify({
                type: "module",
                exports: {
                    "./engine/pack-config": "./pack.mjs",
                    "./config": "./config.mjs",
                },
            }),
        );
        writeFileSync(
            join(moduleDir, "pack.mjs"),
            "export const loadPackConfig = () => ({});\n",
        );
        writeFileSync(
            join(moduleDir, "config.mjs"),
            "export const resolvePackageBuildConfig = () => ({ texinfo: Array(Number(process.env.MANUAL_COUNT)) });\n",
        );
        const npx = join(bin, "npx");
        writeFileSync(
            npx,
            '#!/bin/sh\nprintf "%s" "$INVENTORY"\nexit "${LIST_STATUS:-0}"\n',
        );
        chmodSync(npx, 0o755);
        const output = join(dir, "output");
        const env = {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            KIND: "module",
            GITHUB_OUTPUT: output,
        };
        const run = (step, extra = {}) =>
            spawnSync("bash", ["-eo", "pipefail", "-c", step.run], {
                cwd: dir,
                env: { ...env, ...extra },
                encoding: "utf8",
            });
        const list = steps.get("List the declared Info manuals");
        const guard = steps.get("The assets exist");
        writeFileSync(join(dist, "module.zip"), "zip");
        writeFileSync(join(dist, "module.json"), "{}");
        writeFileSync(join(dir, "build/books.json"), "[]");
        writeFileSync(output, "");
        assert.equal(run(list, { MANUAL_COUNT: "0", LIST_STATUS: "1" }).status, 0);
        assert.deepEqual(
            JSON.parse(readFileSync(join(dir, "build/info-assets.json"), "utf8")),
            [],
        );
        assert.equal(run(guard).status, 0);
        rmSync(join(dir, "build/info-assets.json"));
        assert.notEqual(run(guard).status, 0);
        writeFileSync(join(dir, "build/info-assets.json"), "{");
        assert.notEqual(run(guard).status, 0);
        assert.notEqual(
            run(list, { MANUAL_COUNT: "1", LIST_STATUS: "1" }).status,
            0,
        );
        for (const inventory of [
            "bad",
            "[]",
            '["dir"]',
            '["dir","../bad.info"]',
            JSON.stringify(["dir", "bad\\path.info"]),
            JSON.stringify(["dir", "café guide.info"]),
            JSON.stringify(["dir", "bad\nname.info"]),
            JSON.stringify(["dir", "bad\u0000name.info"]),
            '["dir","a.info","a.info"]',
            '["dir","a.texi"]',
        ]) {
            assert.notEqual(
                run(list, { MANUAL_COUNT: "1", INVENTORY: inventory }).status,
                0,
                inventory,
            );
        }
        const listed = run(list, {
            MANUAL_COUNT: "2",
            INVENTORY: '["first.info","second.info","dir"]',
        });
        assert.equal(listed.status, 0, listed.stderr);
        assert.notEqual(run(guard).status, 0);
        for (const name of ["first.info", "second.info", "dir"])
            writeFileSync(join(dist, name), name);
        writeFileSync(join(dist, "second.info"), "");
        assert.notEqual(run(guard).status, 0);
        writeFileSync(join(dist, "second.info"), "manual");
        assert.equal(run(guard).status, 0);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("release: an advertised index accepts a legacy producer and checks its optional checksum", () => {
    const run = stepsByName(load(GITEA, "release-foundry-package.yml"), "release").get("The assets exist").run;
    const dir = mkdtempSync(join(tmpdir(), "release-assets-"));
    try {
        mkdirSync(join(dir, "build/dist"), { recursive: true });
        const put = (name, data) => writeFileSync(join(dir, "build/dist", name), data);
        const bytes = '{"id":"a"}\n';
        const checksum = `${createHash("sha256").update(bytes).digest("hex")}  content.jsonl\n`;
        put("module.zip", "zip");
        put("module.json", JSON.stringify({ flags: { metadataUrl: "https://example.test/content.jsonl" } }));
        put("content.jsonl", bytes);
        writeFileSync(join(dir, "build/books.json"), "[]");
        writeFileSync(join(dir, "build/info-assets.json"), "[]");
        const output = join(dir, "output");
        const check = () => {
            writeFileSync(output, "");
            return spawnSync("bash", ["-eo", "pipefail", "-c", run], { cwd: dir, env: { ...process.env, KIND: "module", GITHUB_OUTPUT: output }, encoding: "utf8" });
        };
        put("unrelated.jsonl.sha256", "unrelated checksum");
        const legacy = check();
        assert.equal(legacy.status, 0, legacy.stderr);
        assert.equal(readFileSync(output, "utf8"), "checksum=\n");
        put("content.jsonl.sha256", "");
        assert.notEqual(check().status, 0, "an empty checksum must fail");
        put("content.jsonl.sha256", checksum.replace("content.jsonl", "other.jsonl"));
        assert.notEqual(check().status, 0, "a checksum for another filename must fail");
        put("content.jsonl.sha256", `${"0".repeat(64)}  content.jsonl\n`);
        assert.notEqual(check().status, 0, "a checksum for different bytes must fail");
        put("content.jsonl.sha256", checksum);
        const result = check();
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(join(dir, "build/dist/content.jsonl.sha256"), "utf8"), checksum);
        assert.equal(readFileSync(join(dir, "build/dist/module.zip"), "utf8"), "zip");
        assert.equal(readFileSync(join(dir, "build/dist/content.jsonl"), "utf8"), bytes);
        assert.equal(readFileSync(output, "utf8"), "checksum=build/dist/content.jsonl.sha256\n");
        assert.equal(readFileSync(join(dir, "build/dist/unrelated.jsonl.sha256"), "utf8"), "unrelated checksum");
        assert.match(result.stdout, /content\.jsonl\.sha256/);
        rmSync(join(dir, "build/dist/content.jsonl"));
        assert.notEqual(check().status, 0, "an advertised missing index must fail");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("release: website assets require a filename-bound checksum", () => {
    const run = stepsByName(load(GITEA, "release-foundry-package.yml"), "release").get("The assets exist").run;
    const dir = mkdtempSync(join(tmpdir(), "release-website-guard-"));
    try {
        const moduleDir = join(dir, "node_modules/@heroiclands/package-build");
        const dist = join(dir, "build/dist");
        const website = join(dir, "build/website-images");
        mkdirSync(moduleDir, { recursive: true });
        mkdirSync(dist, { recursive: true });
        mkdirSync(website, { recursive: true });
        writeFileSync(join(moduleDir, "package.json"), JSON.stringify({ type: "module", exports: { "./engine/pack-config": "./pack.mjs" } }));
        writeFileSync(join(moduleDir, "pack.mjs"), 'export const loadPackConfig = () => ({ contentPackage: "tpkg" });\n');
        writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.0" }));
        writeFileSync(join(dist, "module.zip"), "package");
        writeFileSync(join(dist, "module.json"), "{}");
        writeFileSync(join(dir, "build/books.json"), "[]");
        writeFileSync(join(dir, "build/info-assets.json"), "[]");
        const name = "tpkg-website-1.0.0.zip";
        const bytes = Buffer.from("website image fixture");
        const sidecar = join(website, `${name}.sha256`);
        const digest = createHash("sha256").update(bytes).digest("hex");
        const output = join(dir, "output");
        writeFileSync(join(website, name), bytes);
        const check = () => {
            writeFileSync(output, "");
            return spawnSync("bash", ["-eo", "pipefail", "-c", run], {
                cwd: dir,
                env: { ...process.env, KIND: "module", WEBSITE_IMAGES: "true", GITHUB_OUTPUT: output },
                encoding: "utf8",
            });
        };
        assert.notEqual(check().status, 0, "a missing sidecar must fail");
        writeFileSync(sidecar, `${digest}  other.zip\n`);
        assert.notEqual(check().status, 0, "a sidecar naming another file must fail");
        writeFileSync(sidecar, `${"0".repeat(64)}  ${name}\n`);
        assert.notEqual(check().status, 0, "a sidecar with another digest must fail");
        writeFileSync(sidecar, `${digest}  ${name}\n`);
        const result = check();
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(output, "utf8"), `website=build/website-images/${name}\nwebsite_checksum=build/website-images/${name}.sha256\nchecksum=\n`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("release: the checkout takes the bot token and the whole history", () => {
    const checkout = stepsByName(load(GITEA, "release-foundry-package.yml"), "decide").get("Checkout code");
    assert.equal(checkout.with.token, "${{ secrets.RELEASE_BOT_TOKEN }}");
    assert.equal(checkout.with["fetch-depth"], 0);
});

test("release: the published Release is stamped with its milestone, before the post-release script", () => {
    const steps = stepsByName(load(GITEA, "release-foundry-package.yml"), "release");
    const names = [...steps.keys()];
    const stamp = steps.get("Stamp the release milestone");
    assert.equal(names.indexOf("Stamp the release milestone"), names.indexOf("Create GitHub Release") + 1);
    assert.equal(names.at(-1), "Post-release");
    assert.equal(stamp.uses, "HeroicLands/.github/actions/stamp-release-milestone@" + PIN + "");
    assert.equal(expression(stamp.if), "steps.decide.outputs.release == 'true'");
    assert.equal(stamp["continue-on-error"], true);
    assert.equal(stamp["timeout-minutes"], 10, "a hung connection cannot hold back Post-release");
    assert.deepEqual(stamp.with, {
        token: "${{ secrets.RELEASE_BOT_TOKEN }}",
        tag: "${{ steps.decide.outputs.tag }}",
    });
});

test("release: the decision carries the resume block, the already-released guard and the tag", () => {
    const run = stepsByName(load(GITEA, "release-foundry-package.yml"), "decide").get("Decide whether to release").run;
    assert.match(run, /# RESUME-BEGIN/);
    assert.notEqual(withoutResume(run), run, "the decision has no resume block");
    assert.match(run, /TAG="v\$VERSION"/);
    assert.match(run, /git ls-remote --exit-code --tags origin "refs\/tags\/\$TAG"/);
    assert.match(run, /Tag \$TAG already exists — nothing to release\./);
});

test("deploy: the completeness check counts no pages and declares no page bounds", () => {
    const workflow = load(GITEA, "deploy-package-site.yml");
    const inputs = Object.keys(workflow.on.workflow_call.inputs);
    assert.ok(!inputs.includes("min-pages"), "min-pages is still declared");
    assert.ok(!inputs.includes("max-pages"), "max-pages is still declared");
    const steps = stepsByName(workflow, "deploy");
    const guard = steps.get("Verify the tree is a complete site");
    assert.deepEqual(Object.keys(guard.env).sort(), ["PKG", "SITE"]);
    assert.doesNotMatch(guard.run, /\$pages|\$MIN|\$MAX|wc -l/);
    const pkg = steps.get("Read the package");
    assert.deepEqual(Object.keys(pkg.env).sort(), ["CONFIG", "SUFFIX"]);
    assert.equal(steps.get("Build the site").run, 'npm run "$BUILD_SCRIPT"');
    assert.equal(steps.get("Build the site").env.BUILD_SCRIPT, "${{ inputs.build-script }}");
});

test("deploy-internal: the workflow declares no page bounds", () => {
    const workflow = load(GITEA, "deploy-internal-site.yml");
    const inputs = Object.keys(workflow.on.workflow_call.inputs);
    assert.ok(!inputs.includes("min-pages") && !inputs.includes("max-pages"));
    const env = workflow.jobs.deploy.env;
    assert.ok(!("MIN_PAGES" in env) && !("MAX_PAGES" in env));
});

test("deploy: the build step is given no forge token, only the optional GitHub API token", () => {
    const workflow = load(GITEA, "deploy-package-site.yml");
    const build = stepsByName(workflow, "deploy").get("Build the site");
    assert.deepEqual(Object.keys(build.env), ["BUILD_SCRIPT", "PACKAGE_BUILD_GITHUB_API_TOKEN"]);
    assert.equal(build.env.PACKAGE_BUILD_GITHUB_API_TOKEN, "${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}");
    assert.equal(workflow.on.workflow_call.secrets.PACKAGE_BUILD_GITHUB_API_TOKEN.required, false);
    assert.ok(!("PACKAGE_BUILD_GITHUB_API_TOKEN" in workflow.jobs.deploy.env), "the token is step-level, not job-level");
});

test("release: the GitHub API token reaches only the build steps, never a job or a shell body", () => {
    const workflow = load(GITEA, "release-foundry-package.yml");
    assert.equal(workflow.on.workflow_call.secrets.PACKAGE_BUILD_GITHUB_API_TOKEN.required, false);
    const holders = [];
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
        assert.ok(!("PACKAGE_BUILD_GITHUB_API_TOKEN" in (job.env ?? {})), `${jobName} exposes the token job-wide`);
        for (const step of job.steps ?? []) {
            assert.ok(!/PACKAGE_BUILD_GITHUB_API_TOKEN/.test(step.run ?? ""), `"${step.name}" names the token in a shell body`);
            if (step.env && "PACKAGE_BUILD_GITHUB_API_TOKEN" in step.env) holders.push(step.name);
        }
    }
    assert.deepEqual(holders.sort(), ["Build the books", "Build the package", "Build website images", "Fetch the dependencies", "Fetch website dependencies", "Package the release"]);
});

test("every runs-on in a Gitea workflow is a declared label", () => {
    let checked = 0;
    for (const file of readdirSync(new URL(`${GITEA}/workflows/`, root))) {
        for (const job of Object.values(load(GITEA, file).jobs ?? {})) {
            if (!("runs-on" in job)) continue;
            assertLabel(job["runs-on"]);
            checked += 1;
        }
    }
    assert.ok(checked > 0, "no runs-on was checked");
});

test("a runs-on without a declared label is refused", () => {
    assert.throws(() => assertLabel("gpu"), /not a declared runner label/);
    assert.doesNotThrow(() => assertLabel("light"));
    assert.doesNotThrow(() => assertLabel("ubuntu-vm"));
});

/** The outputs an `actions/<name>/action.yml` in this repository declares. */
const actionOutputs = (name) =>
    Object.keys(parse(readFileSync(new URL(`actions/${name}/action.yml`, root), "utf8")).outputs ?? {});

test("every step output a Gitea workflow reads is one the shared action declares", () => {
    // An output name that does not exist reads as the empty string with no
    // error, so a renamed output silently skips every step gated on it.
    let checked = 0;
    for (const file of readdirSync(new URL(`${GITEA}/workflows/`, root))) {
        const workflow = load(GITEA, file);
        // Comments may quote a wrong spelling as the example of what breaks.
        const source = text(GITEA, file)
            .split("\n")
            .filter((line) => !/^\s*#/.test(line))
            .join("\n");
        for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
            const shared = new Map();
            for (const step of job.steps ?? []) {
                const match = /^HeroicLands\/\.github\/actions\/([a-z-]+)@[0-9a-f]{40}$/.exec(step.uses ?? "");
                if (match && step.id) shared.set(step.id, match[1]);
            }
            for (const [id, action] of shared) {
                const declared = actionOutputs(action);
                const pattern = new RegExp(`steps\\.${id}\\.outputs(?:\\.([A-Za-z0-9_]+)|\\['([^']+)'\\])`, "g");
                for (const m of source.matchAll(pattern)) {
                    const name = m[1] ?? m[2];
                    assert.ok(declared.includes(name), `${file} (${jobName}) reads steps.${id}.outputs ${name}, which actions/${action} does not declare`);
                    if (name.includes("-")) assert.equal(m[2], name, `${file} reads the kebab-case output ${name} without bracket notation`);
                    checked += 1;
                }
            }
        }
    }
    assert.ok(checked > 0, "no shared action output was checked");
});

describe("release-npm-package.yml", () => {
    const file = "release-npm-package.yml";
    const workflow = load(GITEA, file);
    const source = text(GITEA, file);
    const code = source
        .split("\n")
        .filter((line) => !/^\s*#/.test(line))
        .join("\n");
    const steps = stepsByName(workflow, "release");

    test("its one job carries the Gitea gate and nothing else runs", () => {
        assert.deepEqual(Object.keys(workflow.jobs), ["release"]);
        assert.equal(expression(workflow.jobs.release.if), `github.server_url != ${HOST} && vars.HL_RELEASE_ENABLED == 'true'`);
        assert.deepEqual(Object.keys(workflow.on), ["workflow_call"]);
    });

    test("it never publishes and holds no npm or GitHub credential", () => {
        for (const banned of [
            /npm\s+publish/,
            /deploy:npm/,
            /changeset\s+publish/,
            /id-token/,
            /NPM_TOKEN|NODE_AUTH_TOKEN/,
            /registry-url/,
            /GH_RELEASE_TOKEN|github-release/,
            /secrets:\s*inherit/,
            /changesets\/action|softprops|create-github-app-token|RELEASE_APP/,
        ]) {
            assert.doesNotMatch(code, banned, `${file} matches ${banned}`);
        }
        assert.deepEqual(Object.keys(workflow.on.workflow_call.secrets), ["RELEASE_BOT_TOKEN"]);
        const used = new Set([...code.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]));
        assert.deepEqual([...used], ["RELEASE_BOT_TOKEN"]);
        for (const step of steps.values()) {
            assert.ok(!/\bnpm\b(?!\s+ci\b)/.test(step.run ?? ""), `"${step.name}" runs npm for something other than ci`);
        }
    });

    test("it versions, then tags only when no changesets are pending", () => {
        assert.deepEqual([...steps.keys()], [
            "Checkout code",
            "Setup Node",
            "Install dependencies",
            "Create or update the Version Packages PR",
            "Tag the version commit",
            "Stamp the release milestone",
        ]);
        const versionPr = steps.get("Create or update the Version Packages PR");
        assert.equal(versionPr.uses, "HeroicLands/.github/actions/version-pr@" + PIN + "");
        assert.equal(versionPr.id, "changesets");
        assert.equal(versionPr.with.token, "${{ secrets.RELEASE_BOT_TOKEN }}");
        const tag = steps.get("Tag the version commit");
        assert.equal(tag.uses, "HeroicLands/.github/actions/release-tag@" + PIN + "");
        assert.equal(tag.id, "tag");
        assert.equal(expression(tag.if), "steps.changesets.outputs['has-changesets'] == 'false'");
        assert.equal(steps.get("Install dependencies").run, "npm ci");
    });

    test("it stamps the release milestone only when it pushed the tag, and never fails on it", () => {
        const stamp = steps.get("Stamp the release milestone");
        assert.equal(stamp.uses, "HeroicLands/.github/actions/stamp-release-milestone@" + PIN + "");
        assert.equal(expression(stamp.if), "steps.tag.outputs.pushed == 'true'");
        assert.equal(stamp["continue-on-error"], true);
        assert.equal(stamp["timeout-minutes"], 10);
        assert.deepEqual(stamp.with, {
            token: "${{ secrets.RELEASE_BOT_TOKEN }}",
            tag: "${{ steps.tag.outputs.tag }}",
        });
    });

    test("the checkout takes the bot token and the whole history", () => {
        const checkout = steps.get("Checkout code");
        assert.equal(checkout.with.token, "${{ secrets.RELEASE_BOT_TOKEN }}");
        assert.equal(checkout.with["fetch-depth"], 0);
    });

    test("it shares the Foundry release's concurrency shape and names no host", () => {
        assert.deepEqual(workflow.jobs.release.concurrency, {
            group: "npm-package-release-${{ github.repository }}",
            "cancel-in-progress": false,
        });
        assert.equal(workflow.jobs.release["runs-on"], "ubuntu-latest");
        for (const [, ref] of code.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)) {
            assert.ok(!/^https?:/.test(ref), `uses: ${ref} names a host; use the bare owner/repo form`);
        }
        for (const [, body] of code.matchAll(/\$\{\{([^}]*)\}\}/g)) {
            if (/server_url|api_url/.test(body)) {
                assert.equal(expression(body), `github.server_url != ${HOST} && vars.HL_RELEASE_ENABLED == 'true'`);
            }
        }
    });
});

describe("stamp-release-milestones.yml", () => {
    const file = "stamp-release-milestones.yml";
    const workflow = load(GITEA, file);
    const steps = stepsByName(workflow, "stamp");

    test("it is only called, on Gitea, with the bot token as its one secret", () => {
        assert.deepEqual(Object.keys(workflow.on), ["workflow_call"]);
        assert.deepEqual(Object.keys(workflow.jobs), ["stamp"]);
        assert.equal(expression(workflow.jobs.stamp.if), `github.server_url != ${HOST}`);
        assert.deepEqual(Object.keys(workflow.on.workflow_call.secrets), ["RELEASE_BOT_TOKEN"]);
        const used = new Set([...text(GITEA, file).matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]));
        assert.deepEqual([...used], ["RELEASE_BOT_TOKEN"]);
    });

    test("a dry run is the default and a backfill is opt-in", () => {
        const inputs = workflow.on.workflow_call.inputs;
        assert.deepEqual(inputs["dry-run"], { ...inputs["dry-run"], type: "boolean", default: true });
        assert.deepEqual(inputs.backfill, { ...inputs.backfill, type: "boolean", default: false });
        assert.equal(inputs.tag.default, "");
    });

    test("it checks out the whole history and passes every input to the action", () => {
        const checkout = steps.get("Checkout the history");
        assert.equal(checkout.with.token, "${{ secrets.RELEASE_BOT_TOKEN }}");
        assert.equal(checkout.with["fetch-depth"], 0);
        const stamp = steps.get("Stamp the release milestones");
        assert.equal(stamp.uses, "HeroicLands/.github/actions/stamp-release-milestone@" + PIN + "");
        assert.equal(stamp["continue-on-error"], true);
        assert.deepEqual(stamp.with, {
            token: "${{ secrets.RELEASE_BOT_TOKEN }}",
            tag: "${{ inputs.tag }}",
            "dry-run": "${{ inputs.dry-run }}",
            backfill: "${{ inputs.backfill }}",
        });
    });
});

describe("e2e-full.yml", () => {
    const file = "e2e-full.yml";
    const workflow = load(GITEA, file);
    const code = text(GITEA, file)
        .split("\n")
        .filter((line) => !/^\s*#/.test(line))
        .join("\n");
    const steps = stepsByName(workflow, "e2e");

    test("it is only called, and takes the package and its build script", () => {
        assert.deepEqual(Object.keys(workflow.on), ["workflow_call"]);
        const inputs = workflow.on.workflow_call.inputs;
        assert.deepEqual(Object.keys(inputs).sort(), ["build-script", "package", "s3"]);
        assert.equal(inputs.s3.default, false);
        assert.equal(inputs.s3.type, "boolean");
        assert.equal(inputs.package.required, true);
        assert.equal(inputs["build-script"].default, "build:noci");
        assert.equal(workflow.on.workflow_call.secrets, undefined);
    });

    test("its one job runs on the e2e label and holds no secret", () => {
        assert.deepEqual(Object.keys(workflow.jobs), ["e2e"]);
        assert.equal(workflow.jobs.e2e["runs-on"], "e2e");
        assert.doesNotMatch(code, /secrets\./);
        assert.deepEqual(workflow.permissions, { contents: "read" });
    });

    test("it builds, then runs the package's own e2e:full", () => {
        assert.deepEqual([...steps.keys()], [
            "Checkout code",
            "Place the package's settings",
            "Install dependencies",
            "Build the stage",
            "Run the full suite",
            "Upload the Cypress output",
            "Remove the package's settings",
        ]);
        assert.equal(steps.get("Build the stage").run, 'npm run "$BUILD_SCRIPT"');
        assert.equal(steps.get("Build the stage").env.BUILD_SCRIPT, "${{ inputs.build-script }}");
        assert.match(steps.get("Run the full suite").run, /^npm run e2e:full 2>&1 \| tee e2e-full\.log \|\| status=\$\?$/m);
        assert.match(steps.get("Run the full suite").run, /^exit "\$status"$/m);
        assert.equal(expression(steps.get("Upload the Cypress output").if), "failure()");
        assert.equal(expression(steps.get("Remove the package's settings").if), "always()");
    });

    test("an input reaches a script only through the environment", () => {
        for (const step of steps.values()) {
            assert.doesNotMatch(step.run ?? "", /\$\{\{\s*inputs\./, `"${step.name}" interpolates an input into its script`);
        }
    });

    test("the settings come from the runner's secrets directory and the data root from its e2e root", () => {
        const place = steps.get("Place the package's settings");
        assert.equal(place.env.PACKAGE, "${{ inputs.package }}");
        assert.equal(place.env.S3, "${{ inputs.s3 }}");
        assert.ok(place.run.includes('echo "FOUNDRYVTT_CONTAINER_S3=1"'));
        assert.ok(place.run.includes('echo "SOHL_E2E_S3=1"'));
        assert.match(place.run, /settings="\$HL_E2E_SECRETS\/\$PACKAGE\.env\.local"/);
        assert.match(place.run, /install -m 600 "\$settings" \.env\.local/);
        for (const line of [
            'echo "FOUNDRYVTT_TEST_DATA=$HL_E2E_ROOT/data"',
            'echo "FOUNDRYVTT_CACHE=$HL_E2E_ROOT/cache"',
            'echo "CYPRESS_CACHE_FOLDER=$HL_E2E_ROOT/cypress"',
        ]) {
            assert.ok(place.run.includes(line), `missing: ${line}`);
        }
    });
});

describe("release-foundry-package.yml: the book job", () => {
    const gitea = load(GITEA, "release-foundry-package.yml");
    const all = stepsByName(gitea, ["decide", "release"]);

    test("it runs on the runner the caller names, and only when one is named", () => {
        assert.equal(gitea.jobs.book["runs-on"], "${{ inputs.book-runner || 'ubuntu-latest' }}");
        assert.equal(gitea.on.workflow_call.inputs["book-runner"].default, "");
        assert.equal(gitea.on.workflow_call.inputs["book-runner"].required, false);
    });

    test("an empty book runner finds no books to hand over", () => {
        const step = gitea.jobs.decide.steps.find((s) => s.name === "Find the declared books");
        assert.match(step.run, /-z "\$BOOK_RUNNER"/);
        assert.equal(step.env.BOOK_RUNNER, "${{ inputs.book-runner }}");
    });

    test("the book job always runs and only its steps are gated; the release waits for it with a plain condition", () => {
        const opted = "needs.decide.outputs.release == 'true' && needs.decide.outputs.books == 'true' && inputs.book-runner != ''";
        assert.equal(gitea.jobs.book.if, undefined, "a skippable book job would skip the release");
        assert.deepEqual([].concat(gitea.jobs.book.needs), ["decide"]);
        const [note, ...work] = gitea.jobs.book.steps;
        assert.equal(note.if, undefined);
        assert.ok(work.length > 0);
        for (const step of work) assert.equal(expression(step.if), opted, `"${step.name}" is not gated on the opt-in`);
        assert.deepEqual([].concat(gitea.jobs.release.needs).sort(), ["book", "decide", "website"]);
        const release = expression(gitea.jobs.release.if);
        assert.equal(release, "needs.decide.outputs.release == 'true'");
        assert.ok(!/always\(\)|\.result/.test(release), "a skipped need skips the job whatever always() says");
    });

    test("the release takes the books only when they were built", () => {
        const down = stepsByName(gitea, ["decide", "release"]).get("Fetch the books");
        assert.match(expression(down.if), /needs\.decide\.outputs\.books == 'true'/);
        const pack = stepsByName(gitea, ["decide", "release"]).get("Package the release");
        assert.equal(pack.env.BOOKS_PREBUILT, "${{ needs.decide.outputs.books == 'true' }}");
    });

    test("the book job checks the recipe environment after installing and before building the books", () => {
        const names = gitea.jobs.book.steps.map((s) => s.name);
        const check = names.indexOf("Check the recipe environment");
        assert.ok(check > names.indexOf("Install dependencies"));
        assert.ok(check < names.indexOf("Build the books"));
        assert.equal(gitea.jobs.book.steps[check].run, "npx --no-install package-build website-images --check-environment --check-network");
    });

    test("the books travel as one artifact, uploaded by the book job and downloaded by the release", () => {
        const up = gitea.jobs.book.steps.find((s) => /actions\/upload-artifact@/.test(s.uses ?? ""));
        const down = all.get("Fetch the books");
        assert.ok(up && down, "the artifact hand-over is missing a half");
        assert.equal(up.with.name, down.with.name);
        assert.equal(down.with.path, "build/dist");
        assert.equal(up.with["if-no-files-found"], "error");
    });

    test("the book job names no secret beyond the checkout token and the GitHub API token and reaches the script through the environment", () => {
        const source = JSON.stringify(gitea.jobs.book);
        assert.deepEqual([...new Set([...source.matchAll(/secrets\.([A-Za-z_]+)/g)].map((m) => m[1]))].sort(), ["PACKAGE_BUILD_GITHUB_API_TOKEN", "RELEASE_BOT_TOKEN"]);
        for (const step of gitea.jobs.book.steps) {
            assert.ok(!/\$\{\{/.test(step.run ?? ""), `"${step.name}" interpolates an expression into a shell body`);
        }
    });
});

test("release: website images use only the read-only API token and are required when enabled", () => {
    const workflow = load(GITEA, "release-foundry-package.yml");
    const website = workflow.jobs.website;
    assert.equal(workflow.on.workflow_call.inputs["website-images"].default, false);
    assert.equal(website.if, undefined);
    assert.equal(website.needs, "decide");
    assert.deepEqual([...new Set([...JSON.stringify(website).matchAll(/secrets\.([A-Za-z_]+)/g)].map((m) => m[1]))], ["PACKAGE_BUILD_GITHUB_API_TOKEN"]);
    const steps = stepsByName(workflow, "website");
    assert.equal(steps.get("Checkout for website images").with["persist-credentials"], false);
    for (const name of ["Fetch website dependencies", "Build website images"]) {
        assert.equal(steps.get(name).env.PACKAGE_BUILD_GITHUB_API_TOKEN, "${{ secrets.PACKAGE_BUILD_GITHUB_API_TOKEN }}");
    }
    assert.match(steps.get("Build website images").run, /npx --no-install package-build website-images --out build\/website-images/);
    const names = website.steps.map((s) => s.name);
    const check = names.indexOf("Check the recipe environment");
    assert.ok(check > names.indexOf("Install website dependencies"));
    assert.ok(check < names.indexOf("Build website images"));
    assert.equal(steps.get("Check the recipe environment").run, "npx --no-install package-build website-images --check-environment --check-network");
    assert.equal(steps.get("Check the recipe environment").if, "${{ needs.decide.outputs.release == 'true' && inputs.website-images }}");
    assert.equal(steps.get("Hand over website images").with["if-no-files-found"], "error");
    const release = stepsByName(workflow, "release");
    assert.equal(release.get("Fetch website images").with.path, "build/website-images");
    assert.match(release.get("The assets exist").run, /sha256sum --check --strict/);
    assert.match(release.get("The assets exist").run, /website_checksum/);
    assert.match(stepsByName(workflow, "decide").get("Decide whether to release").run, /\$website \+ "\.sha256"/);
});

test("github-snapshot: deleting other GitHub refs is off by default and reaches the action", () => {
    const workflow = load(GITEA, "github-snapshot.yml");
    const input = workflow.on.workflow_call.inputs["delete-other-refs"];
    assert.equal(input.type, "boolean");
    assert.equal(input.default, false);
    const step = stepsByName(workflow, "snapshot").get("Publish the snapshot");
    assert.equal(step.with["delete-other-refs"], "${{ inputs.delete-other-refs }}");
    assert.equal(step.with.force, "${{ inputs.force }}");
    const action = parse(readFileSync(new URL("actions/github-snapshot/action.yml", root), "utf8"));
    assert.equal(action.inputs["delete-other-refs"].default, "false");
    assert.equal(action.runs.steps[0].env.SNAPSHOT_DELETE_OTHER_REFS, "${{ inputs.delete-other-refs }}");
});

test("every step that calls this repository's own action pins it by full commit SHA, the same one throughout", () => {
    const pins = new Set();
    for (const file of readdirSync(new URL(`${GITEA}/workflows/`, root)).filter((name) => name.endsWith(".yml"))) {
        const workflow = load(GITEA, file);
        for (const job of Object.values(workflow.jobs ?? {})) {
            for (const step of job.steps ?? []) {
                const match = /^HeroicLands\/\.github\/actions\/[a-z0-9-]+@(.+)$/.exec(step.uses ?? "");
                if (!match) continue;
                assert.match(match[1], /^[0-9a-f]{40}$/, `${file}: ${step.uses} must be pinned by full commit SHA`);
                pins.add(match[1]);
            }
        }
    }
    assert.ok(pins.size > 0, "no step calls a shared action");
    assert.equal(pins.size, 1, `shared actions must share one pinned commit, found ${[...pins].join(", ")}`);
});
