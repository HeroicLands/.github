/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readPublicationReceipt } from "./publish.mjs";

test("the script runs when reached through a symlinked directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "entry-guard-"));
    try {
        symlinkSync(new URL(".", import.meta.url).pathname, join(dir, "linked"), "dir");
        const result = spawnSync(process.execPath, [join(dir, "linked", "publish.mjs")], {
            cwd: dir,
            env: {},
            encoding: "utf8",
            input: "",
        });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /invalid package prefix/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

const manifest = {
    schemaVersion: 1,
    package: "thalorna",
    baseUrl: "https://www.preview.pupluppy.internal/thalorna/",
    assetsOrigin: "https://cdn.preview.pupluppy.internal",
};
const published = {
    schemaVersion: 1,
    package: "thalorna",
    sourceSha: "a".repeat(40),
    builtAt: "2026-11-06T00:00:00.000Z",
    publishedAt: "2026-11-06T01:00:00.000Z",
    baseUrl: manifest.baseUrl,
    assetsOrigin: manifest.assetsOrigin,
    pageCount: 2,
};
const served = (body) => async () =>
    new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
    });

test("a published receipt may name the other host of each preview tree", async () => {
    const legacy = {
        ...published,
        baseUrl: "https://www.internal.heroiclands.org/thalorna/",
        assetsOrigin: "https://cdn.internal.heroiclands.org",
    };
    assert.deepEqual(await readPublicationReceipt(manifest, { fetchImpl: served(legacy) }), legacy);
    for (const mixed of [{ baseUrl: legacy.baseUrl }, { assetsOrigin: legacy.assetsOrigin }])
        assert.deepEqual(
            await readPublicationReceipt(manifest, {
                fetchImpl: served({ ...published, ...mixed }),
            }),
            { ...published, ...mixed },
        );
});

for (const [name, change] of [
    ["an unrelated site host", { baseUrl: "https://www.example.org/thalorna/" }],
    ["an unrelated CDN host", { assetsOrigin: "https://cdn.example.org" }],
    [
        "the other site host for another package",
        { baseUrl: "https://www.internal.heroiclands.org/sohl/" },
    ],
    [
        "the other site host without its package",
        { baseUrl: "https://www.internal.heroiclands.org/" },
    ],
    ["the site host as its CDN origin", { assetsOrigin: "https://www.internal.heroiclands.org" }],
    ["a different package", { package: "sohl" }],
    ["an extra key", { extra: true }],
]) {
    test(`a published receipt naming ${name} is rejected`, async () => {
        await assert.rejects(
            readPublicationReceipt(manifest, {
                fetchImpl: served({ ...published, ...change }),
            }),
            /published receipt schema rejected/,
        );
    });
}
