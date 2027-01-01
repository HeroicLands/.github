/*
 * This file is part of HeroicLands.
 * Copyright (c) 2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  createReadStream,
  createWriteStream,
  renameSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import { assetFiles, fileDigest } from "../github-release/github-release.mjs";
import { isEntryPoint } from "../lib/entry.mjs";

/** Stage selected files and return paths containing the verified server bytes. */
export async function stage({
  apiUrl,
  repository,
  token,
  tag,
  commit,
  prerelease,
  files,
  outputDir,
  verifyTag,
  body = "",
}) {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    !/^v[A-Za-z0-9._+-]+$/.test(tag) ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    typeof prerelease !== "boolean"
  )
    throw new Error("Invalid release identity");
  const base = new URL(apiUrl);
  const root = `${base.origin}${base.pathname.replace(/\/$/, "")}/repos/${repository}`;
  async function call(method, url, options = {}) {
    if (new URL(url).origin !== base.origin)
      throw new Error("Release asset URL is outside the forge");
    const response = await fetch(url, {
      method,
      redirect: "error",
      headers: {
        Authorization: `token ${token}`,
        ...(options.json ? { "Content-Type": "application/json" } : {}),
        ...(options.body ? { "Content-Type": "application/octet-stream" } : {}),
      },
      ...(options.body ? { duplex: "half" } : {}),
      body: options.json ? JSON.stringify(options.json) : options.body,
    });
    if (!response.ok)
      throw new Error(
        `${method} ${new URL(url).pathname}: HTTP ${response.status}`,
      );
    return response;
  }
  async function list(path) {
    const all = [];
    const seen = new Set();
    for (let page = 1; page <= 10000; page++) {
      const response = await call(
        "GET",
        `${root}${path}${path.includes("?") ? "&" : "?"}limit=50&page=${page}`,
      );
      const items = await response.json();
      if (!Array.isArray(items))
        throw new Error("Forge returned an invalid list");
      for (const item of items) {
        if (!Number.isInteger(item.id) || seen.has(item.id))
          throw new Error("Forge returned duplicate release pages");
        seen.add(item.id);
      }
      all.push(...items);
      if (items.length < 50) return all;
    }
    throw new Error("Forge release pagination exceeded its limit");
  }
  await verifyTag(tag, commit);
  const selected = assetFiles(files);
  for (const file of selected) file.digest = await fileDigest(file.path);
  const releases = (await list("/releases")).filter(
    (release) => release.tag_name === tag,
  );
  if (releases.length > 1) throw new Error("Multiple releases name the tag");
  let release = releases[0];
  if (!release) {
    release = await (
      await call("POST", `${root}/releases`, {
        json: {
          tag_name: tag,
          target_commitish: commit,
          name: `Release ${tag}`,
          body,
          draft: true,
          prerelease,
        },
      })
    ).json();
  }
  if (
    release.tag_name !== tag ||
    release.prerelease !== prerelease ||
    !Number.isInteger(release.id)
  ) {
    throw new Error("The release identity or channel differs");
  }
  const path = `/releases/${release.id}/assets`;
  const listAssets = async () => {
    const assets = await (await call("GET", `${root}${path}`)).json();
    if (!Array.isArray(assets))
      throw new Error("Forge returned an invalid asset list");
    return assets;
  };
  let assets = await listAssets();
  const selectedNames = new Set(selected.map((file) => file.name));
  if (
    new Set(assets.map((asset) => asset.name)).size !== assets.length ||
    assets.some((asset) => !selectedNames.has(asset.name))
  ) {
    throw new Error("The release contains unexpected or duplicate assets");
  }
  async function read(asset, destination) {
    if (
      !Number.isInteger(asset.id) ||
      !/^[a-f0-9-]{36}$/i.test(asset.uuid ?? "")
    )
      throw new Error("Invalid asset identity");
    const prefix = base.pathname.replace(/\/api\/v1\/?$/, "");
    const response = await call(
      "GET",
      `${base.origin}${prefix}/attachments/${asset.uuid}`,
    );
    if (!response.body) throw new Error("Asset response has no body");
    const hash = createHash("sha256");
    const meter = new Transform({
      transform(chunk, encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body),
      meter,
      destination
        ? createWriteStream(destination, { flags: "wx" })
        : new Writable({
            write(chunk, encoding, callback) {
              callback();
            },
          }),
    );
    return `sha256:${hash.digest("hex")}`;
  }
  for (const file of selected) {
    const asset = assets.find((item) => item.name === file.name);
    if (!asset) {
      if (!release.draft)
        throw new Error(`Published release is missing ${file.name}`);
      continue;
    }
    if ((await read(asset)) !== file.digest)
      throw new Error(`Release asset ${file.name} differs`);
  }
  for (const file of selected) {
    if (assets.some((item) => item.name === file.name)) continue;
    if ((await fileDigest(file.path)) !== file.digest)
      throw new Error(`${file.name} changed during staging`);
    const asset = await (
      await call(
        "POST",
        `${root}${path}?name=${encodeURIComponent(file.name)}`,
        { body: Readable.toWeb(createReadStream(file.path)) },
      )
    ).json();
    if (asset.name !== file.name || (await read(asset)) !== file.digest)
      throw new Error(`Upload of ${file.name} differs`);
  }
  assets = await listAssets();
  if (
    assets.length !== selected.length ||
    assets.some((asset) => !selectedNames.has(asset.name))
  )
    throw new Error("Release asset set changed");
  await verifyTag(tag, commit);
  mkdirSync(outputDir, { recursive: true });
  const verified = [];
  const temporary = mkdtempSync(join(outputDir, ".staging-"));
  try {
    for (const file of selected) {
      const asset = assets.find((item) => item.name === file.name);
      if (!asset) throw new Error(`Release asset ${file.name} disappeared`);
      const temp = join(temporary, file.name);
      if ((await read(asset, temp)) !== file.digest)
        throw new Error(`Release asset ${file.name} changed`);
      verified.push(join(outputDir, file.name));
    }
    for (const file of selected)
      renameSync(join(temporary, file.name), join(outputDir, file.name));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  await verifyTag(tag, commit);
  if (release.draft) {
    release = await (
      await call("PATCH", `${root}/releases/${release.id}`, {
        json: { draft: false },
      })
    ).json();
    if (
      release.draft !== false ||
      release.tag_name !== tag ||
      release.prerelease !== prerelease
    )
      throw new Error("Release publication was not confirmed");
  }
  await verifyTag(tag, commit);
  return verified;
}

async function main() {
  const {
    GITHUB_SERVER_URL,
    GITHUB_REPOSITORY,
    STAGE_TOKEN,
    STAGE_TAG,
    STAGE_PRERELEASE,
    STAGE_FILES,
    STAGE_BODY_PATH,
    GITHUB_OUTPUT,
  } = process.env;
  const git = (...args) => {
    const result = spawnSync("git", args, { encoding: "utf8" });
    if (result.status !== 0) throw new Error("Cannot verify release tag");
    return result.stdout.trim();
  };
  const commit = git("rev-parse", "HEAD^{commit}");
  const verifyTag = async (tag, expected) => {
    const refs = git(
      "ls-remote",
      "--tags",
      "origin",
      `refs/tags/${tag}`,
      `refs/tags/${tag}^{}`,
    );
    const entries = new Map(
      refs.split("\n").map((line) => line.split(/\s+/).reverse()),
    );
    if (
      (entries.get(`refs/tags/${tag}^{}`) ??
        entries.get(`refs/tags/${tag}`)) !== expected ||
      git("rev-parse", `refs/tags/${tag}^{commit}`) !== expected
    )
      throw new Error("Release tag does not name the release commit");
  };
  if (!STAGE_TOKEN || !["true", "false"].includes(STAGE_PRERELEASE))
    throw new Error("Missing token or invalid release channel");
  const files = await stage({
    apiUrl: `${GITHUB_SERVER_URL}/api/v1`,
    repository: GITHUB_REPOSITORY,
    token: STAGE_TOKEN,
    tag: STAGE_TAG,
    commit,
    prerelease: STAGE_PRERELEASE === "true",
    files: STAGE_FILES,
    outputDir: "build/gitea-release",
    verifyTag,
    body: STAGE_BODY_PATH ? readFileSync(STAGE_BODY_PATH, "utf8") : "",
  });
  appendFileSync(
    GITHUB_OUTPUT,
    `files<<GITEA_ASSETS_EOF\n${files.join("\n")}\nGITEA_ASSETS_EOF\n`,
  );
}
if (isEntryPoint(import.meta.url))
  main().catch((error) => {
    console.error(`gitea-release: error: ${error.message}`);
    process.exitCode = 1;
  });
