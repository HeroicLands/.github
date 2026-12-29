/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Close the GitHub issues that `actions/github-issue-sync` planned to close.
 *
 * Each change closes one issue of the workflow's own repository through
 * `github-write.mjs`, the only module that writes to GitHub. The plan
 * is checked before anything is written: every change must name the
 * workflow's repository, and when its closes exceed the cap, nothing is
 * written. A close as `duplicate` that GitHub refuses with 422 is made again
 * as `not_planned`, because GitHub can tie a duplicate close to the issue it
 * duplicates and the forge label does not say which. A redirect means the
 * issue moved to another repository after the plan was made; the close is not
 * followed there, and the change is reported as a dead link, not a failure. A
 * change that fails is reported, and the others go on.
 * @module
 */

import { appendFileSync, readFileSync } from "node:fs";
import { ApiError } from "../lib/forge.mjs";
import { isEntryPoint } from "../lib/entry.mjs";
import { redact, secretValues } from "../lib/redact.mjs";
import { capped, parseMaxCloses } from "../github-issue-sync/plan.mjs";
import { closeIssue } from "./github-write.mjs";

/**
 * Apply a plan of closes.
 *
 * @param {{version: number, changes: import("../github-issue-sync/plan.mjs").StateChange[]}} plan
 * @param {{repository: string, token: string, maxCloses: number, fetch?: typeof fetch, secrets?: string[]}} options
 * @returns {Promise<{summary: string[], errors: string[], applied: object[], dead: object[]}>}
 */
export async function apply(plan, { repository, token, maxCloses, fetch, secrets = [] }) {
    const summary = ["## GitHub issue closes", ""];
    const errors = [];
    const applied = [];
    const dead = [];
    if (plan?.version !== 1 || !Array.isArray(plan.changes)) {
        errors.push("the plan is not a version 1 plan; nothing is written");
        return { summary, errors, applied, dead };
    }
    const foreign = plan.changes.filter((c) => c.repository !== repository);
    if (foreign.length) {
        errors.push(`the plan names another repository than ${repository}; nothing is written`);
        return { summary, errors, applied, dead };
    }
    if (plan.changes.some((c) => c.state !== "closed")) {
        errors.push("the plan holds a change that is not a close; nothing is written");
        return { summary, errors, applied, dead };
    }
    const cap = capped(plan.changes, maxCloses);
    if (cap.over) {
        summary.push(`${cap.closes} closes are more than the cap of ${maxCloses}; nothing is written.`);
        return { summary, errors, applied, dead };
    }
    for (const change of cap.changes) {
        try {
            let reason = change.reason;
            try {
                await closeIssue({ ...change, reason }, { token, fetch });
            } catch (err) {
                if (!(reason === "duplicate" && err instanceof ApiError && err.status === 422)) throw err;
                reason = "not_planned";
                await closeIssue({ ...change, reason }, { token, fetch });
            }
            applied.push({ number: change.number, reason });
            summary.push(`- Closed GitHub #${change.number} as ${reason}.`);
        } catch (err) {
            if (err instanceof ApiError && err.status >= 300 && err.status < 400) {
                dead.push({ number: change.number, twin: change.twin });
                summary.push(`- Dead link: GitHub #${change.number} (twin #${change.twin}): moved to another repository; not closed.`);
                continue;
            }
            errors.push(`GitHub #${change.number}: ${redact(err.message, secrets)}`);
        }
    }
    if (!cap.changes.length) summary.push("No GitHub issue needed closing.");
    return { summary, errors, applied, dead };
}

/** Run as the action's step: close the planned issues, write the summary, fail on an error. */
async function main() {
    const env = process.env;
    const secrets = secretValues(env);
    try {
        const plan = JSON.parse(readFileSync(env.STATE_PLAN, "utf8"));
        const outcome = await apply(plan, {
            repository: env.GITHUB_REPOSITORY,
            token: env.STATE_TOKEN,
            maxCloses: parseMaxCloses(env.STATE_MAX_CLOSES),
            secrets,
        });
        for (const line of outcome.errors) console.log(`::error title=github issue close::${line}`);
        const text = `${outcome.summary.join("\n")}\n`;
        console.log(text);
        if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
        if (outcome.errors.length) process.exitCode = 1;
    } catch (err) {
        console.log(`::error title=github issue close::${redact(err.message, secrets)}`);
        process.exitCode = 1;
    }
}

if (isEntryPoint(import.meta.url)) await main();
