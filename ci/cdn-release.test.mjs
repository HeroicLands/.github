/* SPDX-License-Identifier: GPL-3.0-or-later */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
    PUBLISHER,
    fetchWebsiteRelease,
    readReleaseTree,
    releaseChecksum,
    releaseTag,
    runCdn,
    verifiedWebsiteZip,
} from "../actions/internal-site-deploy/publish.mjs";

const TAG = "v1.4.2";
const ZIP_NAME = "thalorna-website-1.4.2.zip";
const ZIP_BYTES = Buffer.from("PK\u0003\u0004 fixture website images");
const CHECKSUM = createHash("sha256").update(ZIP_BYTES).digest("hex");
const CHECKSUM_TEXT = `${CHECKSUM}  ${ZIP_NAME}\n`;

async function workspace(t, { config = "package-build.config.yaml", extra = [] } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cdn-release-test-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const release = path.join(root, "release");
    await fs.mkdir(release);
    await fs.writeFile(
        path.join(release, "package.json"),
        JSON.stringify({
            name: "thalorna",
            version: "1.4.2",
            repository: {
                type: "git",
                url: "git+https://github.com/HeroicLands/thalorna.git",
            },
        }),
    );
    if (config) await fs.writeFile(path.join(release, config), "contentPackage: thalorna\n");
    for (const name of extra) await fs.writeFile(path.join(release, name), "");
    return { root, release, website: path.join(root, "website-release") };
}

async function downloaded(website, { bytes = ZIP_BYTES, text = CHECKSUM_TEXT } = {}) {
    await fs.mkdir(website, { recursive: true });
    await fs.writeFile(path.join(website, ZIP_NAME), bytes);
    await fs.writeFile(path.join(website, `${ZIP_NAME}.sha256`), text);
}

function fakeGitHub({ release = {}, zipBytes = ZIP_BYTES, checksumText = CHECKSUM_TEXT } = {}) {
    const requests = [];
    const assets = [
        { id: 11, name: ZIP_NAME, state: "uploaded", size: zipBytes.length },
        {
            id: 12,
            name: `${ZIP_NAME}.sha256`,
            state: "uploaded",
            size: checksumText.length,
        },
        { id: 13, name: "system.zip", state: "uploaded", size: 10 },
    ];
    const body = { tag_name: TAG, draft: false, assets, ...release };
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

test("the release tree is read as data and refuses files that carry code or settings", async (t) => {
    const { release } = await workspace(t);
    assert.deepEqual(await readReleaseTree(release, TAG), {
        owner: "HeroicLands",
        repo: "thalorna",
        version: "1.4.2",
    });
    await assert.rejects(readReleaseTree(release, "v1.4.3"), /version is not v1\.4\.3/);
    for (const name of ["package-build.config.mjs", ".env", ".env.local"]) {
        const tree = await workspace(t, { extra: [name] });
        await assert.rejects(
            readReleaseTree(tree.release, TAG),
            new RegExp(name.replace(".", "\\.")),
        );
    }
    const bare = await workspace(t, { config: null });
    await assert.rejects(readReleaseTree(bare.release, TAG), /no package-build\.config\.yaml/);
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
});

test("fetch without a token sends no Authorization header anywhere", async (t) => {
    const { release, website } = await workspace(t);
    const github = fakeGitHub();
    await fetchWebsiteRelease({
        root: release,
        out: website,
        env: { RELEASE_TAG: TAG, RELEASE_CHECKSUM: CHECKSUM },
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
        "a release without the checksum file",
        {
            release: {
                assets: [{ id: 11, name: ZIP_NAME, state: "uploaded", size: ZIP_BYTES.length }],
            },
        },
        /has no .*\.sha256/,
    ],
    [
        "a release without a website ZIP",
        { release: { assets: [] } },
        /exactly one website image ZIP/,
    ],
    [
        "an asset still uploading",
        {
            release: {
                assets: [
                    { id: 11, name: ZIP_NAME, state: "new", size: ZIP_BYTES.length },
                    {
                        id: 12,
                        name: `${ZIP_NAME}.sha256`,
                        state: "uploaded",
                        size: CHECKSUM_TEXT.length,
                    },
                ],
            },
        },
        /not a complete release asset/,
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
    assert.equal(await verifiedWebsiteZip(website, CHECKSUM), path.resolve(website, ZIP_NAME));
    await assert.rejects(verifiedWebsiteZip(website, "f".repeat(64)), /RELEASE_CHECKSUM/);
    await fs.writeFile(path.join(website, ZIP_NAME), "replaced after download");
    await assert.rejects(verifiedWebsiteZip(website, CHECKSUM), /does not match RELEASE_CHECKSUM/);
    await fs.writeFile(path.join(website, "extra.txt"), "x");
    await assert.rejects(verifiedWebsiteZip(website, CHECKSUM), /one ZIP and its \.sha256/);
});

const cdnEnv = {
    PATH: process.env.PATH,
    SET: "extra.json",
    SET_NAME: "Extra art",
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
    assert.equal(calls.length, 0);
});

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
