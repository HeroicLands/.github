/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const load = (forge, file) =>
  parse(
    readFileSync(
      new URL(`../${forge}/workflows/${file}`, import.meta.url),
      "utf8",
    ),
  );
const GITEA = ".gitea";

test("internal page, CDN and nightly preview adapters checkout the same helper tag on Gitea", () => {
  const pins = [
    "deploy-internal-site.yml",
    "publish-package-cdn.yml",
    "nightly-preview.yml",
  ].map((file) => {
    const workflow = load(GITEA, file);
    const trusted = Object.values(workflow.jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.with?.repository === "HeroicLands/.github");
    assert.equal(
      trusted.length,
      1,
      `${file} must checkout exactly one trusted helper`,
    );
    const step = trusted[0];
    assert.match(step.uses, /^actions\/checkout@[a-f0-9]{40}$/);
    assert.match(
      step.with.ref ?? "",
      /^helper-v[0-9]+$/,
      `${file} helper ref must be a helper tag such as helper-v2`,
    );
    assert.equal(step.with.repository, "HeroicLands/.github");
    assert.equal(step.with["github-server-url"], "https://git.pupluppy.internal");
    assert.equal(step.with["persist-credentials"], false);
    return step.with.ref;
  });
  assert.equal(
    new Set(pins).size,
    1,
    "page, CDN and preview helpers must use the same tag",
  );
});
