/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Holds the shared broken-link issue form to its shape and holds
 * `docs/broken-link-form.md` to the repositories that need a local copy.
 *
 * Needs `yaml`: `npm ci --prefix ci`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const form = parse(read(".github/ISSUE_TEMPLATE/broken-link.yml"));
const doc = read("docs/broken-link-form.md");

test("the form asks for the address followed and nothing else is required", () => {
  assert.equal(form.name, "Broken link");
  const required = form.body
    .filter((field) => field.validations?.required)
    .map((field) => field.id);
  assert.deepEqual(required, ["followed-address"]);
});

test("the doc lists every repository with local templates", () => {
  for (const repo of [
    "thalorna",
    "Song-of-Heroic-Lands-FoundryVTT",
    "package-build",
    "fonts",
    "emacs",
  ]) {
    assert.match(doc, new RegExp(`\\| \`${repo}\``));
  }
});

test("the doc names the file to add and the config setting", () => {
  assert.match(doc, /\.github\/ISSUE_TEMPLATE\/broken-link\.yml/);
  assert.match(doc, /blank_issues_enabled: true/);
});
