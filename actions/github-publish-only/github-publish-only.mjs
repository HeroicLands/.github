/*
 * This file is part of HeroicLands.
 * Copyright (c) 2024-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Hold a repository's GitHub workflows to a publish-only allowlist.
 *
 * GitHub is a push mirror. Its workflows publish (npm with provenance, a
 * GitHub Release, a deploy) and run no test, lint or check: those run on
 * Gitea. The guard is an allowlist, not a list of bad patterns, so a step
 * nobody listed fails as surely as a test does.
 *
 * The allowlist file, `.gitea/github-publish-only.json` by default, holds:
 *
 * - `workflows`: every file under `.github/workflows/`, each with its exact
 *   job ids and its exact `on:` triggers.
 * - `uses`: the actions a step or a job may call, by name without the ref.
 *   Every ref is a full commit SHA.
 * - `npmRunScripts`: the scripts `npm run` may name.
 * - `commands`: every command line a `run:` block may hold, exactly as the
 *   shell sees it, with continuation lines joined and comments dropped.
 *
 * A repository with no allowlist file allows no workflow, and passes while
 * `.github/workflows/` holds none.
 *
 * Some rules hold whatever the allowlist says. A workflow runs only on a tag
 * push or by hand, never on a pull request. No job id, job name, npm script or
 * command line names a test, lint, check or type check, or runs `npx`. Every
 * `npm publish` carries `--provenance`. A job has no matrix, service or
 * container.
 *
 * @module
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

/** Trigger names a GitHub workflow may use. */
const TRIGGERS = new Set(["push", "workflow_dispatch"]);

/** Keys a job may carry. `strategy`, `services` and `container` are absent. */
const JOB_KEYS = new Set([
  "name",
  "runs-on",
  "permissions",
  "environment",
  "concurrency",
  "needs",
  "if",
  "env",
  "defaults",
  "outputs",
  "timeout-minutes",
  "steps",
  "uses",
  "with",
  "secrets",
]);

/** Keys a step may carry. */
const STEP_KEYS = new Set([
  "name",
  "id",
  "if",
  "uses",
  "with",
  "env",
  "run",
  "shell",
  "working-directory",
  "timeout-minutes",
  "continue-on-error",
]);

/** Keys the allowlist file may carry. */
const ALLOW_KEYS = new Set(["workflows", "uses", "npmRunScripts", "commands"]);

/**
 * Words no job id, job name, allowlisted script or command line may contain.
 * The allowlist cannot override them.
 */
const FORBIDDEN =
  /\b(?:test|check|lint|vitest|jest|mocha|pytest|tox|prettier|eslint|stylelint|markdownlint|tsc|typecheck|coverage)|\bnpx\b|\bnpm\s+(?:t|tst|it|cit)\b/i;

const NPM_RUN = /\bnpm\s+(?:run|run-script|rum|urn)\s+([^\s;&|]+)/g;

const PINNED = /^[^@\s]+@[0-9a-f]{40}$/;

const plain = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Deep equality over parsed YAML and JSON values. */
function same(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => same(v, b[i]))
    );
  }
  if (plain(a) || plain(b)) {
    if (!plain(a) || !plain(b)) return false;
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return same(ka, kb) && ka.every((k) => same(a[k], b[k]));
  }
  return a === b;
}

/** A workflow's triggers as an object, whatever shorthand it is written in. */
export function triggers(on) {
  if (typeof on === "string") return { [on]: null };
  if (Array.isArray(on))
    return Object.fromEntries(on.map((name) => [String(name), null]));
  return plain(on) ? on : {};
}

/**
 * A `run:` block as the command lines the shell sees: continuation lines are
 * joined, and blank and comment lines are dropped.
 */
export function commandLines(run) {
  return String(run)
    .replace(/\s*\\\r?\n\s*/g, " ")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

/** Findings about the allowlist file itself. */
function checkAllow(allow) {
  const findings = [];
  if (!plain(allow)) return ["the allowlist is not an object"];
  for (const key of Object.keys(allow)) {
    if (!ALLOW_KEYS.has(key))
      findings.push(`the allowlist has the unknown key "${key}"`);
  }
  if (!plain(allow.workflows))
    findings.push('the allowlist needs a "workflows" object');
  for (const key of ["uses", "npmRunScripts", "commands"]) {
    const list = allow[key] ?? [];
    if (!Array.isArray(list) || !list.every((v) => typeof v === "string")) {
      findings.push(`the allowlist's "${key}" is not a list of strings`);
    }
  }
  if (findings.length > 0) return findings;
  for (const [file, entry] of Object.entries(allow.workflows)) {
    if (!plain(entry) || !Array.isArray(entry.jobs) || !plain(entry.triggers)) {
      findings.push(
        `the allowlist entry for ${file} needs "jobs" and "triggers"`,
      );
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (key !== "jobs" && key !== "triggers") {
        findings.push(
          `the allowlist entry for ${file} has the unknown key "${key}"`,
        );
      }
    }
    for (const job of entry.jobs) {
      if (FORBIDDEN.test(String(job)))
        findings.push(
          `the allowlist names the job "${job}", which reads as a check`,
        );
    }
  }
  for (const name of allow.npmRunScripts ?? []) {
    if (FORBIDDEN.test(name))
      findings.push(
        `the allowlist lets npm run "${name}", which reads as a check`,
      );
  }
  for (const line of allow.commands ?? []) {
    if (FORBIDDEN.test(line))
      findings.push(
        `the allowlist lists the command "${line}", which reads as a check`,
      );
  }
  return findings;
}

/** Findings about one `run:` block. */
function checkRun(run, allow, where) {
  const findings = [];
  const commands = new Set(allow.commands ?? []);
  const scripts = new Set(allow.npmRunScripts ?? []);
  for (const line of commandLines(run)) {
    const forbidden = line.match(FORBIDDEN);
    if (forbidden)
      findings.push(
        `${where}: "${line}" contains "${forbidden[0]}", which no GitHub workflow runs`,
      );
    for (const [, script] of line.matchAll(NPM_RUN)) {
      if (!scripts.has(script))
        findings.push(
          `${where}: "${line}" runs the npm script "${script}", which is not a publish script`,
        );
    }
    if (/\bnpm\s+publish\b/.test(line) && !/--provenance\b/.test(line)) {
      findings.push(`${where}: "${line}" publishes without --provenance`);
    }
    if (!commands.has(line))
      findings.push(`${where}: "${line}" is not an allowed publish command`);
  }
  return findings;
}

/** Findings about one `uses:` value. */
function checkUses(uses, allow, where) {
  const value = String(uses);
  const name = value.split("@")[0];
  const findings = [];
  if (value.startsWith("./") || value.startsWith("docker://")) {
    findings.push(
      `${where}: uses "${value}", and only allowlisted published actions are allowed`,
    );
  } else if (!(allow.uses ?? []).includes(name)) {
    findings.push(
      `${where}: uses "${name}", which is not an allowed publish action`,
    );
  }
  if (!PINNED.test(value))
    findings.push(`${where}: "${value}" is not pinned to a full commit SHA`);
  return findings;
}

/** Findings about a workflow's triggers. */
function checkTriggers(on, expected, file) {
  const findings = [];
  const found = triggers(on);
  for (const [name, config] of Object.entries(found)) {
    if (!TRIGGERS.has(name)) {
      findings.push(
        `${file}: the trigger "${name}" is not allowed; a GitHub workflow runs on a tag push or by hand`,
      );
    } else if (
      name === "push" &&
      (!plain(config) || !same(Object.keys(config), ["tags"]))
    ) {
      findings.push(
        `${file}: the push trigger must name tags and nothing else`,
      );
    }
  }
  if (!same(found, expected)) {
    findings.push(
      `${file}: the triggers ${JSON.stringify(found)} differ from the allowlist's ${JSON.stringify(expected)}`,
    );
  }
  return findings;
}

/**
 * Hold a repository's GitHub workflows to its publish-only allowlist.
 *
 * @param {{ name: string, parsed: unknown }[]} workflows every file under
 *   `.github/workflows/`, parsed
 * @param {unknown} allow the parsed allowlist file
 * @returns {string[]} findings; none means every workflow only publishes
 */
export function checkPublishOnly(workflows, allow) {
  const findings = checkAllow(allow);
  if (findings.length > 0) return findings;
  const expected = allow.workflows;
  const names = workflows.map((w) => w.name);
  for (const name of names) {
    if (!Object.hasOwn(expected, name))
      findings.push(`${name}: the allowlist does not name this workflow`);
  }
  for (const name of Object.keys(expected)) {
    if (!names.includes(name))
      findings.push(
        `${name}: the allowlist names this workflow, and it does not exist`,
      );
  }
  for (const { name: file, parsed } of workflows) {
    if (!Object.hasOwn(expected, file)) continue;
    if (!plain(parsed)) {
      findings.push(`${file}: the file is not a workflow`);
      continue;
    }
    const entry = expected[file];
    findings.push(...checkTriggers(parsed.on, entry.triggers, file));
    const jobs = plain(parsed.jobs) ? parsed.jobs : {};
    if (!same(Object.keys(jobs).sort(), [...entry.jobs].sort())) {
      findings.push(
        `${file}: the jobs ${JSON.stringify(Object.keys(jobs))} differ from the allowlist's ${JSON.stringify(entry.jobs)}`,
      );
    }
    for (const [id, job] of Object.entries(jobs)) {
      const where = `${file} job ${id}`;
      if (!plain(job)) {
        findings.push(`${where}: the job is not an object`);
        continue;
      }
      for (const label of [id, job.name].filter((v) => typeof v === "string")) {
        const forbidden = label.match(FORBIDDEN);
        if (forbidden)
          findings.push(
            `${where}: the name "${label}" reads as a check ("${forbidden[0]}")`,
          );
      }
      for (const key of Object.keys(job)) {
        if (!JOB_KEYS.has(key))
          findings.push(
            `${where}: the key "${key}" is not allowed in a publish job`,
          );
      }
      if (job.uses !== undefined)
        findings.push(...checkUses(job.uses, allow, where));
      const steps = Array.isArray(job.steps) ? job.steps : [];
      steps.forEach((step, index) => {
        const at = `${where} step ${index + 1}`;
        if (!plain(step)) {
          findings.push(`${at}: the step is not an object`);
          return;
        }
        for (const key of Object.keys(step)) {
          if (!STEP_KEYS.has(key))
            findings.push(
              `${at}: the key "${key}" is not allowed in a publish step`,
            );
        }
        if (
          step.shell !== undefined &&
          step.shell !== "bash" &&
          step.shell !== "sh"
        ) {
          findings.push(
            `${at}: the shell "${step.shell}" is not allowed; use bash or sh`,
          );
        }
        if (step.uses !== undefined)
          findings.push(...checkUses(step.uses, allow, at));
        if (step.run !== undefined)
          findings.push(...checkRun(step.run, allow, at));
      });
    }
  }
  return findings;
}

/** Every workflow file in a directory, parsed. A missing directory has none. */
export function workflowsIn(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => /\.ya?ml$/.test(entry))
    .sort()
    .map((name) => ({
      name,
      parsed: parse(readFileSync(join(dir, name), "utf8")),
    }));
}

/** The allowlist file, parsed. A missing file allows no workflow. */
export function allowlistAt(file) {
  if (!existsSync(file)) return { workflows: {} };
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Check the checkout at `root` and return the findings. */
export function check(root, allowlist, workflows) {
  return checkPublishOnly(
    workflowsIn(resolve(root, workflows)),
    allowlistAt(resolve(root, allowlist)),
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const allowlist =
    process.env.PUBLISH_ONLY_ALLOWLIST || ".gitea/github-publish-only.json";
  const workflows = process.env.PUBLISH_ONLY_WORKFLOWS || ".github/workflows";
  const findings = check(process.cwd(), allowlist, workflows);
  for (const finding of findings)
    console.error(`${allowlist}: error: ${finding}`);
  if (findings.length > 0) {
    console.error(
      `GitHub workflows only publish; tests, lints and checks run on Gitea.`,
    );
    process.exit(1);
  }
  console.log(`${workflows}: every GitHub workflow only publishes.`);
}
