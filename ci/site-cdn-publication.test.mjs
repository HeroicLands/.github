/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Holds the combined publication of a package's pages and CDN tree: staging the
 * CDN tree from a website image ZIP the pinned package-build writes, refusing a
 * ZIP that does not match the build's hash or its own manifest, confining every
 * replacing transfer to `www/<package>/` and `cdn/<package>/`, and writing the
 * completion receipt only after both trees are replaced and the set file reads
 * back.
 *
 * Needs `yaml` (`npm ci --prefix ci`) and the pinned publisher
 * (`npm ci --ignore-scripts --prefix actions/cdn-publisher`), whose own ZIP
 * writer makes the fixtures. The rsync fixture needs `rsync`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
    PACK_CONFIG,
    PREVIEW_ASSETS_ORIGIN,
    createManifest,
    publishValidated,
    readZip,
    receiptFor,
    runQuiet,
    sendPublication,
    setFileName,
    stageWebsite,
    transferArguments,
    transferTarget,
    validateArtifact,
    verifyPublishedCdn,
} from "../actions/internal-site-deploy/publish.mjs";

const sourceSha = "a".repeat(40);
const ZIP_NAME = "thalorna-website-1.4.2.zip";
const SET = "alt-art.json";
const sha256 = (body) => createHash("sha256").update(body).digest("hex");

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
const MEMBERS = [
    member("thalorna-none-icon-sword", "icons/sword.webp", "RIFF icon", true),
    member("thalorna-none-image-castle", "images/castle.webp", "RIFF image", false),
];

/** A publication root with pages, and a website directory with a real ZIP. */
async function workspace(t, { members = MEMBERS, contentPackage = "thalorna" } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "site-cdn-test-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const publication = path.join(root, "publication");
    await fs.mkdir(path.join(publication, "site/thalorna"), { recursive: true });
    await fs.writeFile(path.join(publication, "site/_headers"), "/*\n  X-Test: true\n");
    await fs.writeFile(path.join(publication, "site/thalorna/index.html"), "<main>Home</main>");
    await fs.writeFile(path.join(publication, "site/thalorna/404.html"), "Missing page");
    const website = path.join(root, "website");
    const zip = await writeWebsiteZip({
        contentPackage,
        version: "1.4.2",
        outDir: website,
        members,
    });
    return { root, publication, website, checksum: zip.sha256 };
}

const stageOptions = (checksum) => ({
    package: "thalorna",
    cdnSet: SET,
    checksum,
    setName: "Thalorna illustrated",
});
const context = { package: "thalorna", sourceSha, cdnSet: SET };

test("staging writes every picture and the set file under cdn/<package>/", async (t) => {
    const { publication, website, checksum } = await workspace(t);
    await stageWebsite(publication, website, stageOptions(checksum.toUpperCase()));
    const base = path.join(publication, "cdn/thalorna");
    assert.equal(await fs.readFile(path.join(base, "icons/sword.webp"), "utf8"), "RIFF icon");
    assert.equal(await fs.readFile(path.join(base, "images/castle.webp"), "utf8"), "RIFF image");
    const set = JSON.parse(await fs.readFile(path.join(base, SET), "utf8"));
    assert.deepEqual(set, {
        name: "Thalorna illustrated",
        package: "thalorna",
        assets: [
            {
                address: "thalorna-none-image-castle",
                source: `${PREVIEW_ASSETS_ORIGIN}/thalorna/images/castle.webp`,
                target: "images/castle.webp",
                size: 10,
            },
        ],
    });
    assert.deepEqual((await fs.readdir(path.join(publication, "cdn"))).sort(), ["thalorna"]);
});

test("staging refuses a ZIP that does not match the build's hash", async (t) => {
    const { publication, website } = await workspace(t);
    await assert.rejects(
        stageWebsite(publication, website, stageOptions("0".repeat(64))),
        /WEBSITE_CHECKSUM/,
    );
    await assert.rejects(fs.stat(path.join(publication, "cdn")), { code: "ENOENT" });
});

test("staging refuses another package's ZIP, a second ZIP and an existing cdn tree", async (t) => {
    const other = await workspace(t, { contentPackage: "sohl" });
    await assert.rejects(
        stageWebsite(other.publication, other.website, stageOptions(other.checksum)),
        /one thalorna-website-<version>\.zip/,
    );
    const twice = await workspace(t);
    await fs.copyFile(
        path.join(twice.website, ZIP_NAME),
        path.join(twice.website, "thalorna-website-1.4.3.zip"),
    );
    await assert.rejects(
        stageWebsite(twice.publication, twice.website, stageOptions(twice.checksum)),
        /one thalorna-website-<version>\.zip/,
    );
    const existing = await workspace(t);
    await fs.mkdir(path.join(existing.publication, "cdn/thalorna"), { recursive: true });
    await assert.rejects(
        stageWebsite(existing.publication, existing.website, stageOptions(existing.checksum)),
        /already holds a cdn tree/,
    );
});

test("staging refuses an invalid set file or display name", async (t) => {
    const { publication, website, checksum } = await workspace(t);
    for (const cdnSet of ["default.json", "../x.json", "a/b.json", "set.txt", ""])
        await assert.rejects(
            stageWebsite(publication, website, { ...stageOptions(checksum), cdnSet }),
            /CDN_SET/,
        );
    await assert.rejects(
        stageWebsite(publication, website, { ...stageOptions(checksum), setName: " " }),
        /CDN_SET_NAME/,
    );
    assert.equal(setFileName("alt-art.json"), "alt-art.json");
});

/** Build a ZIP by hand: stored members, central directory and end record. */
function handZip(entries) {
    const locals = [],
        centrals = [];
    let offset = 0;
    for (const [name, data] of entries) {
        const body = Buffer.from(data),
            nameBytes = Buffer.from(name);
        const crc = zlib.crc32(body) >>> 0;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(body.length, 18);
        local.writeUInt32LE(body.length, 22);
        local.writeUInt16LE(nameBytes.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(body.length, 20);
        central.writeUInt32LE(body.length, 24);
        central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt32LE(offset, 42);
        locals.push(local, nameBytes, body);
        centrals.push(central, nameBytes);
        offset += 30 + nameBytes.length + body.length;
    }
    const directory = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, directory, end]);
}

/** Replace the fixture's ZIP and its `.sha256` with `bytes`; returns the new hash. */
async function replaceZip(website, bytes) {
    await fs.writeFile(path.join(website, ZIP_NAME), bytes);
    const checksum = sha256(bytes);
    await fs.writeFile(path.join(website, `${ZIP_NAME}.sha256`), `${checksum}  ${ZIP_NAME}\n`);
    return checksum;
}

const manifestFor = (assets) =>
    JSON.stringify({ package: "thalorna", version: "1.4.2", profile: "website", assets });
const assetFor = (target, body, shipped = false) => ({
    address: `thalorna-none-image-${path.basename(target, ".webp")}`,
    target,
    source: target,
    size: Buffer.byteLength(body),
    sha256: sha256(Buffer.from(body)),
    shipped,
});

test("the ZIP reader reads stored members and refuses duplicates and damaged records", () => {
    const zip = handZip([
        ["website-images.json", "{}"],
        ["images/a.webp", "a"],
    ]);
    assert.deepEqual([...readZip(zip).keys()], ["website-images.json", "images/a.webp"]);
    assert.throws(
        () =>
            readZip(
                handZip([
                    ["images/a.webp", "a"],
                    ["images/a.webp", "b"],
                ]),
            ),
        /repeats/,
    );
    const damaged = Buffer.from(zip);
    damaged[30 + "website-images.json".length] ^= 0xff;
    assert.throws(() => readZip(damaged), /CRC/);
    assert.throws(() => readZip(Buffer.from("not a zip at all, just text....")), /end of central/);
});

for (const [why, entries, pattern] of [
    [
        "a member its manifest does not list",
        [
            ["website-images.json", manifestFor([assetFor("images/a.webp", "a")])],
            ["images/a.webp", "a"],
            ["images/b.webp", "b"],
        ],
        /does not list/,
    ],
    [
        "a member whose bytes differ from its manifest",
        [
            ["website-images.json", manifestFor([assetFor("images/a.webp", "a")])],
            ["images/a.webp", "z"],
        ],
        /does not match its manifest/,
    ],
    [
        "a path that leaves the picture roots",
        [
            ["website-images.json", manifestFor([assetFor("../a.webp", "a")])],
            ["../a.webp", "a"],
        ],
        /invalid picture path/,
    ],
    [
        "a hidden path segment",
        [
            ["website-images.json", manifestFor([assetFor("images/.a.webp", "a")])],
            ["images/.a.webp", "a"],
        ],
        /invalid picture path/,
    ],
    ["no pictures", [["website-images.json", manifestFor([])]], /holds no pictures/],
    [
        "a manifest that is not first",
        [
            ["images/a.webp", "a"],
            ["website-images.json", manifestFor([assetFor("images/a.webp", "a")])],
        ],
        /does not start with/,
    ],
]) {
    test(`staging refuses a ZIP with ${why}`, async (t) => {
        const { publication, website } = await workspace(t);
        const checksum = await replaceZip(website, handZip(entries));
        await assert.rejects(stageWebsite(publication, website, stageOptions(checksum)), pattern);
        await assert.rejects(fs.stat(path.join(publication, "cdn")), { code: "ENOENT" });
    });
}

test("the manifest declares the CDN tree only when the trusted context names a set", async (t) => {
    const { publication, website, checksum } = await workspace(t);
    await stageWebsite(publication, website, stageOptions(checksum));
    const manifest = await createManifest(publication, context);
    assert.equal(manifest.cdnSet, SET);
    assert.deepEqual(
        manifest.files.map((file) => file.key).filter((key) => key.startsWith("cdn/")),
        [
            "cdn/thalorna/alt-art.json",
            "cdn/thalorna/icons/sword.webp",
            "cdn/thalorna/images/castle.webp",
        ],
    );
    await fs.writeFile(path.join(publication, "publication.json"), JSON.stringify(manifest));
    assert.deepEqual(await validateArtifact(publication, context), manifest);
    // Without a set, a cdn tree is undeclared and the artifact is refused.
    await assert.rejects(
        validateArtifact(publication, { package: "thalorna", sourceSha }),
        /publication context mismatch/,
    );
    const pagesOnly = await createManifest(publication, { package: "thalorna", sourceSha });
    await fs.writeFile(path.join(publication, "publication.json"), JSON.stringify(pagesOnly));
    await assert.rejects(
        validateArtifact(publication, { package: "thalorna", sourceSha }),
        /undeclared artifact file/,
    );
});

test("a CDN tree without its set file or without a picture is refused", async (t) => {
    const { publication, website, checksum } = await workspace(t);
    await stageWebsite(publication, website, stageOptions(checksum));
    await fs.rm(path.join(publication, "cdn/thalorna/alt-art.json"));
    let manifest = await createManifest(publication, context);
    await fs.writeFile(path.join(publication, "publication.json"), JSON.stringify(manifest));
    await assert.rejects(validateArtifact(publication, context), /missing CDN payload/);
    await fs.writeFile(path.join(publication, "cdn/thalorna/alt-art.json"), "{}\n");
    await fs.rm(path.join(publication, "cdn/thalorna/icons"), { recursive: true });
    await fs.rm(path.join(publication, "cdn/thalorna/images"), { recursive: true });
    manifest = await createManifest(publication, context);
    await fs.writeFile(path.join(publication, "publication.json"), JSON.stringify(manifest));
    await assert.rejects(validateArtifact(publication, context), /missing CDN payload/);
});

test("a CDN declaration for another package is refused", async (t) => {
    const { publication, website, checksum } = await workspace(t);
    await stageWebsite(publication, website, stageOptions(checksum));
    const manifest = await createManifest(publication, context);
    manifest.files.find((file) => file.key.startsWith("cdn/")).key = "cdn/sohl/alt-art.json";
    await fs.writeFile(path.join(publication, "publication.json"), JSON.stringify(manifest));
    await assert.rejects(validateArtifact(publication, context), /invalid artifact file/);
});

test("every transfer is confined to the package's www or cdn directory", () => {
    assert.equal(transferTarget("www", "thalorna"), "www/thalorna/");
    assert.equal(transferTarget("receipt", "thalorna"), "www/thalorna/");
    assert.equal(transferTarget("cdn-add", "thalorna"), "cdn/thalorna/");
    assert.equal(transferTarget("cdn", "thalorna"), "cdn/thalorna/");
    for (const pkg of ["", "../sohl", "thalorna/..", "a/b", ".", "Thalorna", "1thalorna"])
        assert.throws(() => transferTarget("cdn", pkg), /invalid package prefix/);
    assert.throws(() => transferTarget("root", "thalorna"), /invalid transfer stage/);
    const replace = transferArguments("cdn", "/source", "/list", "ssh", "thalorna");
    assert.ok(replace.includes("--delete-delay"));
    assert.ok(!replace.some((arg) => arg.startsWith("--exclude")));
    assert.equal(replace.at(-1), "preview-publish@192.168.40.15:cdn/thalorna/");
    const add = transferArguments("cdn-add", "/source", "/list", "ssh", "thalorna");
    assert.ok(!add.some((arg) => arg.startsWith("--delete")));
    assert.equal(add.at(-1), "preview-publish@192.168.40.15:cdn/thalorna/");
});

test("pictures land before pages, the CDN is replaced after them, and the receipt comes last", async () => {
    const calls = [];
    await publishValidated(
        { sourceSha, cdnSet: SET },
        {
            withLock: async (fn) => {
                calls.push("lock");
                await fn();
                calls.push("unlock");
            },
            currentMain: async () => "b".repeat(40),
            readReceipt: async () => ({
                sourceSha: calls.includes("receipt") ? sourceSha : "0".repeat(40),
            }),
            isAncestor: async () => true,
            send: async (stage) => calls.push(stage),
            verifyCdn: async () => calls.push("verify"),
        },
    );
    assert.deepEqual(calls, ["lock", "cdn-add", "www", "cdn", "verify", "receipt", "unlock"]);
});

for (const failure of ["outside-main", "cdn-add", "cdn", "verify"]) {
    test(`a ${failure} failure writes no receipt`, async () => {
        const calls = [];
        await assert.rejects(
            publishValidated(
                { sourceSha, cdnSet: SET },
                {
                    withLock: async (fn) => fn(),
                    currentMain: async () => "b".repeat(40),
                    readReceipt: async () => null,
                    isAncestor: async () => failure !== "outside-main",
                    send: async (stage) => {
                        calls.push(stage);
                        if (stage === failure) throw new Error("transfer failed");
                    },
                    verifyCdn: async () => {
                        if (failure === "verify") throw new Error("set missing");
                    },
                },
            ),
        );
        assert.ok(!calls.includes("receipt"));
        if (failure === "outside-main") assert.deepEqual(calls, []);
    });
}

test("the CDN readback compares the published set file with the manifest", async (t) => {
    const { publication, website, checksum } = await workspace(t);
    await stageWebsite(publication, website, stageOptions(checksum));
    const manifest = await createManifest(publication, context);
    const body = await fs.readFile(path.join(publication, "cdn/thalorna/alt-art.json"));
    const urls = [];
    await verifyPublishedCdn(manifest, {
        fetchImpl: async (url) => {
            urls.push(url);
            return new Response(body);
        },
    });
    assert.deepEqual(urls, [`${PREVIEW_ASSETS_ORIGIN}/thalorna/alt-art.json`]);
    await assert.rejects(
        verifyPublishedCdn(manifest, { fetchImpl: async () => new Response("{}\n") }),
        /does not match/,
    );
    await assert.rejects(
        verifyPublishedCdn(manifest, {
            fetchImpl: async () => new Response(null, { status: 404 }),
        }),
        /missing/,
    );
});

test("the real sender replaces both trees and leaves sibling packages alone", async (t) => {
    const { root, publication, website, checksum } = await workspace(t);
    await stageWebsite(publication, website, stageOptions(checksum));
    const manifest = await createManifest(publication, context);
    const remote = path.join(root, "remote");
    const stale = {
        www: path.join(remote, "www/thalorna/old/page.html"),
        cdn: path.join(remote, "cdn/thalorna/images/old.webp"),
        set: path.join(remote, "cdn/thalorna/retired-set.json"),
    };
    const siblings = [
        path.join(remote, "www/sohl/index.html"),
        path.join(remote, "cdn/sohl/images/keep.webp"),
        path.join(remote, "cdn/root.txt"),
    ];
    for (const file of [...Object.values(stale), ...siblings]) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, "old");
    }
    const receiptPath = path.join(remote, "www/thalorna/.preview-publication.json");
    const stages = [];
    await sendPublication(publication, manifest, "HeroicLands/thalorna", undefined, {
        env: { GITEA_TOKEN: "fixture-token", PREVIEW_SSH_PRIVATE_KEY: "fixture-key" },
        fetchImpl: async (url) => {
            if (url.includes("/branches/main")) return Response.json({ commit: { id: sourceSha } });
            if (url.startsWith(PREVIEW_ASSETS_ORIGIN))
                return new Response(
                    await fs.readFile(path.join(remote, "cdn/thalorna/alt-art.json")),
                );
            const receipt = await fs.readFile(receiptPath).catch(() => null);
            return receipt ?
                    new Response(receipt, { headers: { "content-type": "application/json" } })
                :   new Response(null, { status: 404 });
        },
        run: async (command, suppliedArgs, options) => {
            const args = [...suppliedArgs];
            const target = args.at(-1).replace("preview-publish@192.168.40.15:", "");
            stages.push(target);
            args.splice(args.indexOf("-e"), 2);
            args[args.length - 1] = path.join(remote, target) + "/";
            await fs.mkdir(path.dirname(path.join(remote, target)), { recursive: true });
            await runQuiet(command, args, options);
        },
    });
    assert.deepEqual(stages, ["cdn/thalorna/", "www/thalorna/", "cdn/thalorna/", "www/thalorna/"]);
    for (const file of Object.values(stale))
        await assert.rejects(fs.stat(file), { code: "ENOENT" });
    for (const file of siblings) assert.equal(await fs.readFile(file, "utf8"), "old");
    assert.equal(
        await fs.readFile(path.join(remote, "cdn/thalorna/images/castle.webp"), "utf8"),
        "RIFF image",
    );
    assert.equal(JSON.parse(await fs.readFile(receiptPath)).sourceSha, sourceSha);
    assert.deepEqual(
        Object.keys(receiptFor(manifest)).sort(),
        Object.keys(JSON.parse(await fs.readFile(receiptPath))).sort(),
    );
});

test("the sender refuses a source that changed after validation", async (t) => {
    const { publication, website, checksum } = await workspace(t);
    await stageWebsite(publication, website, stageOptions(checksum));
    const manifest = await createManifest(publication, context);
    await fs.rm(path.join(publication, "cdn/thalorna/images"), { recursive: true });
    const stages = [];
    await assert.rejects(
        sendPublication(publication, manifest, "HeroicLands/thalorna", undefined, {
            env: { GITEA_TOKEN: "fixture-token", PREVIEW_SSH_PRIVATE_KEY: "fixture-key" },
            fetchImpl: async (url) =>
                url.includes("/branches/main") ?
                    Response.json({ commit: { id: sourceSha } })
                :   new Response(null, { status: 404 }),
            run: async (command, args) => stages.push(args.at(-1)),
        }),
        /differs from the manifest/,
    );
    assert.deepEqual(stages, []);
});
