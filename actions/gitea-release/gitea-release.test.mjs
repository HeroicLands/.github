/*
 * This file is part of HeroicLands.
 * Copyright (c) 2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { stage } from "./gitea-release.mjs";

const tag = "v1.2.3";
const commit = "a".repeat(40);
const root = "/api/v1/repos/HeroicLands/example";

function forge() {
  const state = {
    release: null,
    assets: [],
    uploads: 0,
    interrupt: false,
    downloads: 0,
    patches: 0,
  };
  const json = (value, status = 200) =>
    new Response(JSON.stringify(value), { status });
  const metadata = ({ bytes, ...asset }) => asset;
  const fetch = async (url, request) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const method = request.method;
    if (method === "GET" && path === `${root}/releases`)
      return json(state.release ? [state.release] : []);
    if (method === "POST" && path === `${root}/releases`) {
      state.release = { id: 1, ...JSON.parse(request.body) };
      return json(state.release, 201);
    }
    if (method === "PATCH" && path === `${root}/releases/1`) {
      state.patches++;
      Object.assign(state.release, JSON.parse(request.body));
      return json(state.release);
    }
    if (method === "GET" && path === `${root}/releases/1/assets`)
      return json(state.assets.map(metadata));
    if (method === "POST" && path === `${root}/releases/1/assets`) {
      if (state.interrupt && state.uploads === 1)
        throw new Error("interrupted");
      assert.equal(request.duplex, "half");
      assert.equal(typeof request.body.getReader, "function");
      state.uploads++;
      const id = state.uploads;
      const asset = {
        id,
        uuid: `${String(id).padStart(8, "0")}-0000-0000-0000-000000000000`,
        name: parsed.searchParams.get("name"),
        bytes: Buffer.from(await new Response(request.body).arrayBuffer()),
      };
      state.assets.push(asset);
      return json(metadata(asset), 201);
    }
    if (method === "GET" && path.startsWith("/attachments/")) {
      state.downloads++;
      const asset = state.assets.find((item) => path.endsWith(item.uuid));
      if (!asset) return new Response("missing", { status: 404 });
      const response = new Response(asset.bytes);
      response.arrayBuffer = () => {
        throw new Error("Asset read must stream");
      };
      return response;
    }
    throw new Error(`Unexpected request ${method} ${path}`);
  };
  return { state, fetch };
}

async function fixture(run, { sidecar = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gitea-release-"));
  const originalFetch = globalThis.fetch;
  const fake = forge();
  globalThis.fetch = fake.fetch;
  try {
    const inputs = {
      "module.zip": "archive",
      "module.json": "manifest",
      "index.jsonl": "index",
    };
    if (sidecar) inputs["index.jsonl.sha256"] = "checksum";
    const files = Object.entries(inputs).map(([name, bytes]) => {
      const file = join(dir, name);
      writeFileSync(file, bytes);
      return file;
    });
    const options = {
      apiUrl: "https://forge.example/api/v1",
      repository: "HeroicLands/example",
      token: "fixture",
      tag,
      commit,
      prerelease: true,
      files: files.join("\n"),
      outputDir: join(dir, "verified"),
      verifyTag: async (actual, sha) => {
        assert.equal(actual, tag);
        assert.equal(sha, commit);
      },
    };
    await run({ ...fake, options, inputs, files });
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("verified download preserves every selected byte for the mirror", async () => {
  await fixture(async ({ state, options, inputs }) => {
    const paths = await stage(options);
    assert.equal(state.release.draft, false);
    assert.equal(state.release.prerelease, true);
    assert.deepEqual(
      paths.map((path) => basename(path)).sort(),
      Object.keys(inputs).sort(),
    );
    for (const path of paths)
      assert.equal(readFileSync(path, "utf8"), inputs[basename(path)]);
    for (const asset of state.assets)
      assert.equal(asset.bytes.toString(), inputs[asset.name]);
  });
});

test("an interrupted upload resumes after checking the staged bytes", async () => {
  await fixture(async ({ state, options, inputs }) => {
    state.interrupt = true;
    await assert.rejects(stage(options), /interrupted/);
    assert.equal(state.release.draft, true);
    state.interrupt = false;
    const paths = await stage(options);
    assert.equal(paths.length, Object.keys(inputs).length);
    assert.equal(state.uploads, paths.length);
  });
});

test("a legacy index without a checksum stages unchanged", async () => {
  await fixture(
    async ({ options }) => {
      const paths = await stage(options);
      assert.ok(paths.some((path) => path.endsWith("index.jsonl")));
      assert.ok(!paths.some((path) => path.endsWith(".sha256")));
    },
    { sidecar: false },
  );
});

test("missing and changed published assets fail without writes", async () => {
  for (const change of ["missing", "changed"]) {
    await fixture(async ({ state, options }) => {
      await stage(options);
      if (change === "missing") state.assets.pop();
      else state.assets[0].bytes = Buffer.from("altered");
      const uploads = state.uploads;
      await assert.rejects(stage(options), /missing|differs/);
      assert.equal(state.uploads, uploads);
    });
  }
});

test("a changed draft asset is rejected before another upload", async () => {
  await fixture(async ({ state, options }) => {
    state.interrupt = true;
    await assert.rejects(stage(options), /interrupted/);
    state.interrupt = false;
    state.assets[0].bytes = Buffer.from("altered");
    await assert.rejects(stage(options), /differs/);
    assert.equal(state.uploads, 1);
  });
});

test("repeated release pages fail without hanging", async () => {
  await fixture(async ({ options }) => {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify(Array.from({ length: 50 }, (_, id) => ({ id }))),
      );
    await assert.rejects(stage(options), /duplicate release pages/);
  });
});

test("a tag change during final downloads prevents publication", async () => {
  await fixture(async ({ state, options }) => {
    options.verifyTag = async () => {
      if (state.downloads >= 5) throw new Error("tag changed");
    };
    await assert.rejects(stage(options), /tag changed/);
    assert.equal(state.release.draft, true);
    assert.equal(state.patches, 0);
  });
});
