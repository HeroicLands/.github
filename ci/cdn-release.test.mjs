/* SPDX-License-Identifier: GPL-3.0-or-later */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
    PACK_CONFIG,
    PUBLISHER,
    fetchWebsiteRelease,
    readReleaseTree,
    releaseChecksum,
    releaseContentPackage,
    releaseRepository,
    releaseTag,
    runCdn,
    verifiedWebsiteZip,
} from "../actions/internal-site-deploy/publish.mjs";

// The release tree's configuration is read by the pinned package-build, which
// workflow parity installs with `npm ci --ignore-scripts --prefix actions/cdn-publisher`.
const TAG = "v1.4.2";
const MIRROR = "HeroicLands/thalorna";
const ZIP_NAME = "thalorna-website-1.4.2.zip";
const CONFIG = [
    "packageKind: modules",
    "contentPackage: thalorna",
    "packs: []",
    "stats:",
    "    lastModifiedBy: cdnfixture000000",
    "compatibility:",
    '    minimum: "13"',
    '    verified: "13"',
    "site:",
    "    assets: https://cdn.example.org",
    "",
].join("\n");
const ZIP_BYTES = Buffer.from("PK\u0003\u0004 fixture website images");
const CHECKSUM = createHash("sha256").update(ZIP_BYTES).digest("hex");
const CHECKSUM_TEXT = `${CHECKSUM}  ${ZIP_NAME}\n`;

async function workspace(
    t,
    {
        config = "package-build.config.yaml",
        extra = [],
        repository = "git+https://github.com/HeroicLands/thalorna.git",
    } = {},
) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cdn-release-test-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const release = path.join(root, "release");
    await fs.mkdir(release);
    await fs.writeFile(
        path.join(release, "package.json"),
        JSON.stringify({
            name: "thalorna",
            version: "1.4.2",
            repository: { type: "git", url: repository },
        }),
    );
    if (config) await fs.writeFile(path.join(release, config), CONFIG);
    for (const name of extra) await fs.writeFile(path.join(release, name), "");
    return { root, release, website: path.join(root, "website-release") };
}

async function downloaded(website, { bytes = ZIP_BYTES, text = CHECKSUM_TEXT } = {}) {
    await fs.mkdir(website, { recursive: true });
    await fs.writeFile(path.join(website, ZIP_NAME), bytes);
    await fs.writeFile(path.join(website, `${ZIP_NAME}.sha256`), text);
}

const API = "https://api.github.com/repos/HeroicLands/thalorna";

/** A release asset as GitHub describes it, attached to `tag` of the mirror. */
function asset(id, name, size, { tag = TAG, state = "uploaded" } = {}) {
    return {
        id,
        name,
        state,
        size,
        url: `${API}/releases/assets/${id}`,
        browser_download_url: `https://github.com/HeroicLands/thalorna/releases/download/${tag}/${name}`,
    };
}

function fakeGitHub({ release = {}, zipBytes = ZIP_BYTES, checksumText = CHECKSUM_TEXT } = {}) {
    const requests = [];
    const assets = [
        asset(11, ZIP_NAME, zipBytes.length),
        asset(12, `${ZIP_NAME}.sha256`, checksumText.length),
        asset(13, "system.zip", 10),
    ];
    const body = {
        id: 7,
        url: `${API}/releases/7`,
        tag_name: TAG,
        draft: false,
        assets,
        ...release,
    };
    const fetchImpl = async (url, options = {}) => {
        requests.push({
            url,
            headers: options.headers ?? {},
            redirect: options.redirect,
        });
        const { origin, pathname } = new URL(url);
        if (origin === "https://api.github.com") {
            if (pathname === `/repos/HeroicLands/thalorna/releases/tags/${TAG}`)
                return Response.json(body);
            const id = /^\/repos\/HeroicLands\/thalorna\/releases\/assets\/(\d+)$/.exec(pathname);
            if (id)
                return new Response(null, {
                    status: 302,
                    headers: {
                        location: `https://objects.example.net/asset/${id[1]}?sig=x`,
                    },
                });
        }
        if (origin === "https://objects.example.net") {
            if (pathname === "/asset/11") return new Response(zipBytes);
            if (pathname === "/asset/12") return new Response(checksumText);
        }
        return new Response("not found", { status: 404 });
    };
    return { fetchImpl, requests };
}

const fetchEnv = {
    RELEASE_REPOSITORY: MIRROR,
    RELEASE_TAG: TAG,
    RELEASE_CHECKSUM: CHECKSUM.toUpperCase(),
    PACKAGE_BUILD_GITHUB_API_TOKEN: "gh-read-only",
};

test("release inputs accept a version tag and a SHA-256, and refuse anything else", () => {
    assert.equal(releaseTag("v25.13.26"), "v25.13.26");
    assert.equal(releaseTag("v1.0.0-rc.1"), "v1.0.0-rc.1");
    for (const bad of ["1.2.3", "v1.2", "v1.2.3;rm", "main", undefined])
        assert.throws(() => releaseTag(bad), /RELEASE_TAG/);
    assert.equal(releaseChecksum(` ${CHECKSUM.toUpperCase()}\n`), CHECKSUM);
    for (const bad of ["", CHECKSUM.slice(1), `sha256:${CHECKSUM}`, undefined])
        assert.throws(() => releaseChecksum(bad), /RELEASE_CHECKSUM/);
});

test("the GitHub mirror is the forge repository's own name in the HeroicLands organization", () => {
    assert.deepEqual(releaseRepository(MIRROR), {
        owner: "HeroicLands",
        repo: "thalorna",
    });
    for (const bad of ["someone/thalorna", "HeroicLands/..", "HeroicLands/a/b", "", undefined])
        assert.throws(() => releaseRepository(bad), /RELEASE_REPOSITORY/);
});

test("the release tree is read as data and refuses files that carry code or settings", async (t) => {
    const { release } = await workspace(t);
    assert.deepEqual(await readReleaseTree(release, TAG, MIRROR), {
        owner: "HeroicLands",
        repo: "thalorna",
        version: "1.4.2",
        config: path.resolve(release, "package-build.config.yaml"),
    });
    await assert.rejects(readReleaseTree(release, "v1.4.3", MIRROR), /version is not v1\.4\.3/);
    for (const name of ["package-build.config.mjs", ".env", ".env.local"]) {
        const tree = await workspace(t, { extra: [name] });
        await assert.rejects(
            readReleaseTree(tree.release, TAG, MIRROR),
            new RegExp(name.replace(".", "\\.")),
        );
    }
    const bare = await workspace(t, { config: null });
    await assert.rejects(
        readReleaseTree(bare.release, TAG, MIRROR),
        /no package-build\.config\.yaml/,
    );
    const both = await workspace(t, { extra: ["package-build.config.yml"] });
    await assert.rejects(readReleaseTree(both.release, TAG, MIRROR), /carries both/);
});

test("the release tree must name the trusted mirror, which no release file can change", async (t) => {
    const { release } = await workspace(t);
    await assert.rejects(readReleaseTree(release, TAG, undefined), /RELEASE_REPOSITORY/);
    await assert.rejects(
        readReleaseTree(release, TAG, "HeroicLands/sohl-kethira-basic"),
        /names HeroicLands\/thalorna, not the GitHub mirror HeroicLands\/sohl-kethira-basic/,
    );
    const elsewhere = await workspace(t, {
        repository: "https://github.com/someone/thalorna",
    });
    await assert.rejects(
        readReleaseTree(elsewhere.release, TAG, MIRROR),
        /not the GitHub mirror HeroicLands\/thalorna/,
    );
    const cased = await workspace(t, {
        repository: "https://github.com/heroiclands/Thalorna",
    });
    assert.equal((await readReleaseTree(cased.release, TAG, MIRROR)).repo, "thalorna");
});

test("the content package comes from the pinned package-build's own loader", async (t) => {
    const { release } = await workspace(t);
    const config = path.resolve(release, "package-build.config.yaml");
    assert.equal(await releaseContentPackage(release, config), "thalorna");
    await fs.writeFile(
        config,
        CONFIG.replace("contentPackage: thalorna", "contentPackage: Bad Name"),
    );
    await assert.rejects(releaseContentPackage(release, config), /contentPackage|configuration/);
});

test("fetch downloads the release's website ZIP and sends the token only to api.github.com", async (t) => {
    const { release, website } = await workspace(t);
    const github = fakeGitHub();
    const zip = await fetchWebsiteRelease({
        root: release,
        out: website,
        env: fetchEnv,
        fetchImpl: github.fetchImpl,
    });
    assert.equal(zip, path.join(website, ZIP_NAME));
    assert.deepEqual(await fs.readFile(zip), ZIP_BYTES);
    assert.equal(await fs.readFile(`${zip}.sha256`, "utf8"), CHECKSUM_TEXT);
    assert.deepEqual((await fs.readdir(website)).sort(), [ZIP_NAME, `${ZIP_NAME}.sha256`]);
    for (const request of github.requests) {
        const api = new URL(request.url).origin === "https://api.github.com";
        assert.equal(request.headers.Authorization, api ? "Bearer gh-read-only" : undefined);
    }
    assert.ok(github.requests.some((r) => r.url.startsWith("https://objects.example.net/")));
    assert.ok(
        github.requests
            .filter((r) => r.url.includes("/releases/assets/"))
            .every((r) => r.redirect === "manual"),
    );
    assert.ok(!github.requests.some((r) => r.url.endsWith("/assets/13")));
    assert.ok(
        github.requests.every(
            (r) => !r.url.startsWith("https://api.github.com/") || r.url.startsWith(`${API}/`),
        ),
        "every API request goes to the trusted mirror",
    );
});

test("fetch without a token sends no Authorization header anywhere", async (t) => {
    const { release, website } = await workspace(t);
    const github = fakeGitHub();
    await fetchWebsiteRelease({
        root: release,
        out: website,
        env: {
            RELEASE_REPOSITORY: MIRROR,
            RELEASE_TAG: TAG,
            RELEASE_CHECKSUM: CHECKSUM,
        },
        fetchImpl: github.fetchImpl,
    });
    assert.ok(github.requests.every((r) => r.headers.Authorization === undefined));
});

for (const [label, options, pattern] of [
    [
        "a checksum the operator did not paste",
        { checksumText: `${"0".repeat(64)}  ${ZIP_NAME}\n` },
        /does not record RELEASE_CHECKSUM/,
    ],
    [
        "ZIP bytes that differ from the checksum",
        { zipBytes: Buffer.from("PK\u0003\u0004 tampered images!") },
        /does not match RELEASE_CHECKSUM/,
    ],
    ["a draft release", { release: { draft: true } }, /not a published GitHub release/],
    [
        "a release with another tag",
        { release: { tag_name: "v1.4.1" } },
        /not a published GitHub release/,
    ],
    [
        "a release that belongs to another repository",
        {
            release: {
                url: "https://api.github.com/repos/someone/thalorna/releases/7",
            },
        },
        /not a published GitHub release of HeroicLands\/thalorna/,
    ],
    [
        "a release without the checksum file",
        { release: { assets: [asset(11, ZIP_NAME, ZIP_BYTES.length)] } },
        /has no thalorna-website-1\.4\.2\.zip\.sha256/,
    ],
    [
        "a release without a website ZIP",
        { release: { assets: [] } },
        /has no thalorna-website-1\.4\.2\.zip$/,
    ],
    [
        "a website ZIP named for another package",
        {
            release: {
                assets: [
                    asset(11, "other-website-1.4.2.zip", ZIP_BYTES.length),
                    asset(12, "other-website-1.4.2.zip.sha256", CHECKSUM_TEXT.length),
                ],
            },
        },
        /has no thalorna-website-1\.4\.2\.zip$/,
    ],
    [
        "a ZIP whose download belongs to another tag",
        {
            release: {
                assets: [
                    asset(11, ZIP_NAME, ZIP_BYTES.length, { tag: "v1.4.1" }),
                    asset(12, `${ZIP_NAME}.sha256`, CHECKSUM_TEXT.length),
                ],
            },
        },
        /not a complete asset of HeroicLands\/thalorna v1\.4\.2/,
    ],
    [
        "an asset served from another repository",
        {
            release: {
                assets: [
                    {
                        ...asset(11, ZIP_NAME, ZIP_BYTES.length),
                        url: "https://api.github.com/repos/someone/thalorna/releases/assets/11",
                    },
                    asset(12, `${ZIP_NAME}.sha256`, CHECKSUM_TEXT.length),
                ],
            },
        },
        /not a complete asset/,
    ],
    [
        "an asset still uploading",
        {
            release: {
                assets: [
                    asset(11, ZIP_NAME, ZIP_BYTES.length, { state: "new" }),
                    asset(12, `${ZIP_NAME}.sha256`, CHECKSUM_TEXT.length),
                ],
            },
        },
        /not a complete asset/,
    ],
]) {
    test(`fetch refuses ${label}`, async (t) => {
        const { release, website } = await workspace(t);
        await assert.rejects(
            fetchWebsiteRelease({
                root: release,
                out: website,
                env: fetchEnv,
                fetchImpl: fakeGitHub(options).fetchImpl,
            }),
            pattern,
        );
    });
}

test("fetch refuses a download directory that already holds files", async (t) => {
    const { release, website } = await workspace(t);
    await fs.mkdir(website);
    await fs.writeFile(path.join(website, "stale.zip"), "x");
    await assert.rejects(
        fetchWebsiteRelease({
            root: release,
            out: website,
            env: fetchEnv,
            fetchImpl: fakeGitHub().fetchImpl,
        }),
        /must be empty/,
    );
});

test("the downloaded ZIP is checked again against the pasted checksum", async (t) => {
    const { website } = await workspace(t);
    await downloaded(website);
    assert.equal(
        await verifiedWebsiteZip(website, CHECKSUM, ZIP_NAME),
        path.resolve(website, ZIP_NAME),
    );
    await assert.rejects(
        verifiedWebsiteZip(website, CHECKSUM, "other-website-1.4.2.zip"),
        /must hold other-website-1\.4\.2\.zip and its \.sha256/,
    );
    await assert.rejects(verifiedWebsiteZip(website, "f".repeat(64), ZIP_NAME), /RELEASE_CHECKSUM/);
    await fs.writeFile(path.join(website, ZIP_NAME), "replaced after download");
    await assert.rejects(
        verifiedWebsiteZip(website, CHECKSUM, ZIP_NAME),
        /does not match RELEASE_CHECKSUM/,
    );
    await fs.writeFile(path.join(website, "extra.txt"), "x");
    await assert.rejects(
        verifiedWebsiteZip(website, CHECKSUM, ZIP_NAME),
        /must hold thalorna-website-1\.4\.2\.zip and its \.sha256/,
    );
});

const cdnEnv = {
    PATH: process.env.PATH,
    SET: "extra.json",
    SET_NAME: "Extra art",
    RELEASE_REPOSITORY: MIRROR,
    RELEASE_TAG: TAG,
    RELEASE_CHECKSUM: CHECKSUM,
};

test("manual CDN dry run runs the pinned publisher in the release tree with the verified ZIP and no secrets", async (t) => {
    const { release, website } = await workspace(t);
    await downloaded(website);
    const calls = [];
    const run = async (...args) => calls.push(args);
    const env = {
        ...cdnEnv,
        DRY_RUN: "true",
        PREVIEW_SSH_PRIVATE_KEY: "never-forward",
        PACKAGE_BUILD_GITHUB_API_TOKEN: "never-forward",
        CDN_ACCESS_KEY_ID: "r2-id",
    };
    await runCdn({ env, run, root: release, website });
    const [command, args, options] = calls[0];
    assert.equal(command, process.execPath);
    assert.deepEqual(args, [
        PUBLISHER,
        "cdn",
        "publish",
        "--dest",
        "internal",
        "--zip",
        path.resolve(website, ZIP_NAME),
        "--set",
        "extra.json",
        "--name",
        "Extra art",
        "--dry-run",
    ]);
    assert.equal(options.cwd, path.resolve(release));
    assert.deepEqual(Object.keys(options.env).sort(), ["LANG", "PATH"]);
    await runCdn({
        env: { ...env, CDN_DEST: "cloudflare", DRY_RUN: "false" },
        run,
        root: release,
        website,
    });
    assert.equal(calls[1][2].env.CDN_ACCESS_KEY_ID, "r2-id");
    assert.equal(calls[1][2].env.PREVIEW_SSH_PRIVATE_KEY, undefined);
    assert.equal(calls[1][2].env.PACKAGE_BUILD_GITHUB_API_TOKEN, undefined);
    assert.ok(!calls[1][1].includes("--dry-run"));
});

test("the publisher path is the locked install under actions/cdn-publisher", () => {
    assert.match(
        PUBLISHER,
        /actions[\\/]cdn-publisher[\\/]node_modules[\\/]@heroiclands[\\/]package-build[\\/]bin[\\/]package-build\.mjs$/,
    );
});

test("no credential reaches the publisher when the ZIP or the release tree fails verification", async (t) => {
    const calls = [];
    const run = async (...args) => calls.push(args);
    const tampered = await workspace(t);
    await downloaded(tampered.website, { bytes: Buffer.from("other bytes") });
    await assert.rejects(
        runCdn({
            env: { ...cdnEnv, CDN_DEST: "cloudflare", CDN_ACCESS_KEY_ID: "r2-id" },
            run,
            root: tampered.release,
            website: tampered.website,
        }),
        /does not match RELEASE_CHECKSUM/,
    );
    const coded = await workspace(t, { extra: ["package-build.config.mjs"] });
    await downloaded(coded.website);
    await assert.rejects(
        runCdn({ env: cdnEnv, run, root: coded.release, website: coded.website }),
        /package-build\.config\.mjs/,
    );
    await assert.rejects(
        runCdn({
            env: { ...cdnEnv, RELEASE_TAG: "main" },
            run,
            root: coded.release,
        }),
        /RELEASE_TAG/,
    );
    const renamed = await workspace(t);
    await fs.mkdir(renamed.website);
    const other = "other-website-1.4.2.zip";
    await fs.writeFile(path.join(renamed.website, other), ZIP_BYTES);
    await fs.writeFile(path.join(renamed.website, `${other}.sha256`), `${CHECKSUM}  ${other}\n`);
    await assert.rejects(
        runCdn({
            env: cdnEnv,
            run,
            root: renamed.release,
            website: renamed.website,
        }),
        /must hold thalorna-website-1\.4\.2\.zip/,
    );
    const unmirrored = await workspace(t);
    await downloaded(unmirrored.website);
    await assert.rejects(
        runCdn({
            env: { ...cdnEnv, RELEASE_REPOSITORY: "HeroicLands/sohl-kethira-basic" },
            run,
            root: unmirrored.release,
            website: unmirrored.website,
        }),
        /not the GitHub mirror/,
    );
    assert.equal(calls.length, 0);
});

const OFFLINE_FETCH = fileURLToPath(new URL("fixtures/offline-fetch.mjs", import.meta.url));

/** A real website ZIP and its `.sha256`, written by the pinned package-build. */
async function websiteFixture(website) {
    const { writeWebsiteZip } = await import(
        pathToFileURL(path.join(path.dirname(PACK_CONFIG), "website-images.mjs")).href
    );
    const member = (address, target, body, shipped) => ({
        address,
        target,
        source: target,
        body: Buffer.from(body),
        shipped,
    });
    return writeWebsiteZip({
        contentPackage: "thalorna",
        version: "1.4.2",
        outDir: website,
        members: [
            member("thalorna-none-icon-sword", "icons/sword.webp", "RIFF icon", true),
            member("thalorna-none-image-castle", "images/castle.webp", "RIFF image", false),
        ],
    });
}

for (const [dest, host] of [
    ["internal", "https://cdn.internal.heroiclands.org"],
    ["cloudflare", "https://cdn.example.org"],
]) {
    test(`the pinned publisher dry-runs a verified fixture ZIP to ${dest} with no credentials`, async (t) => {
        const { release, website } = await workspace(t);
        const { sha256 } = await websiteFixture(website);
        const output = [];
        const env = {
            ...cdnEnv,
            CDN_DEST: dest,
            DRY_RUN: "true",
            RELEASE_CHECKSUM: sha256,
        };
        await runCdn({
            env,
            root: release,
            website,
            // The real publisher, with every fetch answered offline.
            run: (command, args, options) =>
                new Promise((resolve, reject) => {
                    assert.deepEqual(Object.keys(options.env).sort(), ["LANG", "PATH"]);
                    execFile(
                        command,
                        ["--import", OFFLINE_FETCH, ...args],
                        { cwd: options.cwd, env: options.env, timeout: 60000 },
                        (error, stdout, stderr) => {
                            output.push(stdout, stderr);
                            if (error) reject(new Error(`publisher failed: ${stdout}${stderr}`));
                            else resolve();
                        },
                    );
                }),
        });
        const text = output.join("");
        assert.match(text, new RegExp(`Dry run: comparing 2 pictures from ${ZIP_NAME}`));
        assert.match(text, /would upload thalorna\/icons\/sword\.webp/);
        assert.match(text, /would upload thalorna\/images\/castle\.webp/);
        assert.match(text, /Would upload 2, skipped 0, failed 0/);
        const requests = [...text.matchAll(/^offline-fetch (\S+) (\S+)$/gm)];
        assert.ok(requests.length > 0, "the dry run reads the CDN");
        for (const [, method, url] of requests) {
            assert.ok(["GET", "HEAD"].includes(method), `${method} ${url} only reads`);
            assert.ok(url.startsWith(`${host}/thalorna/`), `${url} is under ${host}`);
        }
    });
}

test("internal CDN alias uses pinned identity and cleans private shim after failure", async (t) => {
    const { release, website } = await workspace(t);
    await downloaded(website);
    let temp;
    await assert.rejects(
        runCdn({
            env: {
                ...cdnEnv,
                DRY_RUN: "false",
                PREVIEW_SSH_PRIVATE_KEY: "fixture-key",
            },
            root: release,
            website,
            run: async (command, args, options) => {
                temp = options.env.PATH.split(path.delimiter)[0];
                assert.equal(options.env.CDN_INTERNAL_DESTINATION, "heroiclands-internal:cdn");
                assert.equal(options.env.PREVIEW_SSH_PRIVATE_KEY, undefined);
                assert.equal(options.cwd, path.resolve(release));
                const config = await fs.readFile(path.join(temp, "ssh_config"), "utf8");
                assert.match(config, /HostName 192\.168\.40\.15/);
                assert.match(config, /StrictHostKeyChecking yes/);
                assert.match(config, /GlobalKnownHostsFile \/dev\/null/);
                assert.match(
                    await fs.readFile(path.join(temp, "ssh"), "utf8"),
                    /exec \/usr\/bin\/ssh -F/,
                );
                throw new Error("fixture transfer failed");
            },
        }),
        /fixture transfer failed/,
    );
    await assert.rejects(fs.stat(temp), { code: "ENOENT" });
});

async function cdnWorkflow() {
    const { parse } = await import("yaml");
    return parse(
        await fs.readFile(
            new URL("../.gitea/workflows/publish-package-cdn.yml", import.meta.url),
            "utf8",
        ),
    );
}

test("the CDN workflow takes a release tag and checksum in both triggers", async () => {
    const workflow = await cdnWorkflow();
    for (const trigger of ["workflow_call", "workflow_dispatch"]) {
        for (const input of ["tag", "checksum"]) {
            assert.equal(workflow.on[trigger].inputs[input].required, true);
            assert.equal(workflow.on[trigger].inputs[input].type, "string");
        }
    }
    assert.equal(workflow.on.workflow_call.secrets.PACKAGE_BUILD_GITHUB_API_TOKEN.required, false);
});

test("the CDN workflow runs no release code and hands each credential to one step", async () => {
    const steps = (await cdnWorkflow()).jobs.publish.steps;
    const index = (pattern) => steps.findIndex((step) => pattern.test(step.run ?? ""));
    const release = steps.findIndex((step) => step.with?.path === "release");
    const check = index(/RELEASE_TAG/);
    const install = index(/npm ci/);
    const fetchStep = index(/publish\.mjs cdn-fetch release website-release$/);
    const publish = index(/publish\.mjs cdn release website-release$/);
    assert.ok(check >= 0 && check < release, "inputs are checked before the tag is checked out");
    assert.equal(steps[release].with.ref, "refs/tags/${{ inputs.tag }}");
    assert.equal(steps[release].with["persist-credentials"], false);
    assert.equal(steps[release].with.repository, undefined);
    assert.ok(release < install && install < fetchStep && fetchStep < publish);
    assert.equal(
        steps[install].run,
        "npm ci --ignore-scripts --no-audit --no-fund --prefix trusted-cdn/actions/cdn-publisher",
    );
    assert.equal(steps.filter((step) => /\bnpm\b|\bnpx\b/.test(step.run ?? "")).length, 1);
    for (const step of steps) assert.equal(step.with?.cache, undefined);
    assert.ok(!steps.some((step) => /node_modules\/\.bin|package-build /.test(step.run ?? "")));
    steps.forEach((step, at) => {
        const secrets =
            Object.values(step.env ?? {})
                .join(" ")
                .match(/secrets\.[A-Z_]+/g) ?? [];
        const expected =
            at === fetchStep ? ["secrets.PACKAGE_BUILD_GITHUB_API_TOKEN"]
            : at === publish ?
                [
                    "secrets.PREVIEW_SSH_PRIVATE_KEY",
                    "secrets.CDN_ENDPOINT",
                    "secrets.CDN_BUCKET",
                    "secrets.CDN_ACCESS_KEY_ID",
                    "secrets.CDN_SECRET_ACCESS_KEY",
                ]
            :   [];
        assert.deepEqual(secrets, expected, `${step.name} receives only its own credentials`);
        assert.ok(!/secrets\./.test(JSON.stringify(step.with ?? {})), `${step.name} with`);
    });
    for (const at of [fetchStep, publish]) {
        assert.equal(steps[at].env.RELEASE_TAG, "${{ inputs.tag }}");
        assert.equal(steps[at].env.RELEASE_CHECKSUM, "${{ inputs.checksum }}");
        assert.equal(steps[at].env.RELEASE_REPOSITORY, "${{ github.repository }}");
    }
    for (const step of steps)
        if (step.env && "RELEASE_REPOSITORY" in step.env)
            assert.equal(step.env.RELEASE_REPOSITORY, "${{ github.repository }}");
});

test("the CDN workflow names no input that could choose the GitHub repository", async () => {
    const workflow = await cdnWorkflow();
    for (const trigger of ["workflow_call", "workflow_dispatch"])
        for (const input of Object.keys(workflow.on[trigger].inputs))
            assert.ok(!/repo|mirror|owner/i.test(input), `${trigger} input ${input}`);
});

test("workflow parity installs the pinned publisher with scripts disabled before the tests", async () => {
    const { parse } = await import("yaml");
    const parity = parse(
        await fs.readFile(
            new URL("../.gitea/workflows/workflow-parity.yml", import.meta.url),
            "utf8",
        ),
    );
    const runs = parity.jobs["workflow-parity"].steps.map((step) => step.run ?? "");
    const install = runs.indexOf(
        "npm ci --ignore-scripts --no-audit --no-fund --prefix actions/cdn-publisher",
    );
    assert.ok(install >= 0, "the publisher is installed");
    assert.ok(install < runs.indexOf("node --test ci/*.test.mjs"));
});
