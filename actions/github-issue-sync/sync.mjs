/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Import a repository's GitHub issues and comments into the forge, and plan
 * the GitHub closes for linked issues whose twins are closed.
 *
 * The forge repository and its GitHub mirror share one full name, the
 * workflow's own repository. For it, a run:
 *
 * 1. Scans the forge for twins and the state issue by their markers.
 * 2. Reads the GitHub issues updated since the watermark, less five minutes;
 *    with no watermark, every open issue. Each open issue without a twin gets
 *    one. Pull requests are skipped, and so is a closed issue without a twin.
 * 3. Reads the comments updated in the same window and adds each to its twin
 *    once, keyed by its GitHub comment id. A comment on a closed twin is added
 *    and the twin stays closed. A comment on a pull request or on an issue
 *    without a twin is skipped. Edits and deletions on GitHub are not followed.
 * 4. Backfills each twin whose body holds the pending-backfill line and that
 *    has no completion comment: it reads the issue's whole comment history,
 *    adds the comments the twin lacks, and then adds the completion comment.
 *    A new twin is created with the line, so an issue reopened after older
 *    comments fell outside the window gets them all, and a run that dies part
 *    way leaves the rest to the next run. The twin's body is never edited.
 * 5. Plans the closes (see `plan.mjs`) against every open GitHub issue.
 * 6. Moves the watermark to the newest `updated_at` it read.
 *
 * The plan goes to a JSON file for `actions/github-issue-close`, the only step
 * that holds a GitHub write token. This step reads GitHub with the read-only
 * token and never writes to it. When the closes exceed the cap, the plan is
 * empty and the summary says so. A dead link is a finding, not a failure. A
 * failure is reported, and the step's `failed` output is then `true`; each
 * repository runs in its own job, so one failing does not stop the others.
 * @module
 */

import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApiError, forgeOf } from "../lib/forge.mjs";
import { isEntryPoint } from "../lib/entry.mjs";
import { redact, secretValues } from "../lib/redact.mjs";
import { forgeTwins } from "./forge-twins.mjs";
import { GITHUB_API, githubReader } from "./github-read.mjs";
import { SOURCE_LABEL, sinceOf } from "./markers.mjs";
import { capped, parseMaxCloses, stateChanges } from "./plan.mjs";

/** The newer of two ISO times; either may be null. */
const newer = (a, b) => (!a ? b : !b ? a : Date.parse(b) > Date.parse(a) ? b : a);

/** The GitHub issue number a comment belongs to, from its `issue_url`. */
const issueOf = (comment) => Number(/\/issues\/(\d+)$/.exec(comment.issue_url ?? "")?.[1] ?? NaN);

/** Comments oldest first, ties broken by id. */
const byCreated = (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id;

/**
 * Add to a twin each comment it does not hold yet, oldest first.
 *
 * @returns {Promise<number>} how many comments were added
 */
async function addMissing(side, twin, comments) {
    const imported = await side.importedCommentIds(twin.number);
    let added = 0;
    for (const comment of [...comments].sort(byCreated)) {
        if (imported.has(comment.id)) continue;
        await side.addComment(twin.number, comment);
        imported.add(comment.id);
        added++;
    }
    return added;
}

/**
 * Sync one repository.
 *
 * @param {object} args
 * @param {string} args.repository the forge repository, and its GitHub mirror's full name
 * @param {ReturnType<typeof forgeOf>} args.forge
 * @param {string} args.token the forge token
 * @param {import("./github-read.mjs").GitHubReader} args.reader
 * @param {import("../lib/forge.mjs").RequestOptions} [args.options] forge request options
 * @param {() => Date} [args.now]
 */
export async function syncRepository({ repository, forge, token, reader, options = {}, now = () => new Date() }) {
    const started = now().toISOString();
    const side = forgeTwins(forge, repository, token, options);
    const result = { repository, imported: [], comments: 0, pullRequests: 0, noTwin: 0, changes: [], dead: [] };

    const labelId = await side.sourceLabelId();
    if (labelId === null) throw new Error(`the label ${SOURCE_LABEL} does not exist on the forge, so nothing is imported`);
    const { twins, state } = await side.scan(repository);
    const since = state?.since ? sinceOf(state.since) : null;
    let newest = state?.since ?? null;

    const issues = await reader.issues(repository, since);
    for (const issue of [...issues].sort((a, b) => a.number - b.number)) {
        newest = newer(newest, issue.updated_at);
        if (issue.pull_request) {
            result.pullRequests++;
            continue;
        }
        if (twins.has(issue.number) || issue.state !== "open") continue;
        const { number, body } = await side.createTwin(repository, issue, labelId);
        twins.set(issue.number, { number, state: "open", labels: [SOURCE_LABEL], github: issue.number, body, backfill: true });
        result.imported.push({ github: issue.number, twin: number });
    }

    const byIssue = new Map();
    for (const comment of await reader.comments(repository, since)) {
        newest = newer(newest, comment.updated_at);
        const number = issueOf(comment);
        if (!byIssue.has(number)) byIssue.set(number, []);
        byIssue.get(number).push(comment);
    }
    for (const [number, comments] of byIssue) {
        const twin = twins.get(number);
        if (!twin) {
            result.noTwin += comments.length;
            continue;
        }
        if (twin.backfill) continue;
        result.comments += await addMissing(side, twin, comments);
    }

    for (const twin of [...twins.values()].sort((a, b) => a.github - b.github)) {
        if (!twin.backfill) continue;
        let history;
        try {
            history = await reader.issueComments(repository, twin.github);
        } catch (err) {
            // A deleted or missing issue has no history left to import; the
            // close plan reports its dead link.
            if (!(err instanceof ApiError && [404, 410].includes(err.status))) throw err;
            history = [];
        }
        // A moved issue's comments are read from its new repository; they are
        // kept only while they still name this issue.
        const home = `${GITHUB_API}/repos/${repository}/issues/${twin.github}`.toLowerCase();
        const own = history.filter((c) => String(c.issue_url ?? "").toLowerCase() === home);
        result.comments += await addMissing(side, twin, own);
        await side.finishBackfill(twin.number);
        twin.backfill = false;
    }

    const openList = since ? await reader.openIssues(repository) : issues;
    const open = new Set(openList.filter((i) => !i.pull_request && i.state === "open").map((i) => i.number));
    Object.assign(result, await stateChanges(repository, twins, open, reader));

    const watermark = newest ?? started;
    const normalized = new Date(watermark).toISOString();
    if (!state || state.since !== normalized) await side.writeSince(state, normalized, labelId);
    return result;
}

/**
 * Run the sync for the workflow's repository and build the plan.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{fetch?: typeof fetch, now?: () => Date}} [deps] the GitHub and forge requests share `fetch`
 * @returns {Promise<{summary: string[], errors: string[], plan: {version: 1, changes: import("./plan.mjs").StateChange[]}}>}
 */
export async function run(env, deps = {}) {
    const forge = forgeOf(env);
    if (forge.github) throw new Error("the GitHub issue sync runs on the forge, not on GitHub");
    const repository = env.GITHUB_REPOSITORY;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error("GITHUB_REPOSITORY is not owner/repo");
    if (!env.SYNC_FORGE_TOKEN) throw new Error("no forge token was given");
    const maxCloses = parseMaxCloses(env.SYNC_MAX_CLOSES);
    const options = deps.fetch ? { fetch: deps.fetch } : {};
    const reader = githubReader({ token: env.SYNC_GITHUB_READ_TOKEN || undefined, ...options });
    const secrets = secretValues(env);

    const summary = [`## GitHub issue sync: ${repository}`, ""];
    const errors = [];
    const planned = [];
    try {
        const r = await syncRepository({ repository, forge, token: env.SYNC_FORGE_TOKEN, reader, options, now: deps.now });
        planned.push(...r.changes);
        for (const i of r.imported) summary.push(`- GitHub #${i.github} imported as #${i.twin}.`);
        summary.push(`- ${r.comments} comment(s) imported.`);
        if (r.pullRequests) summary.push(`- ${r.pullRequests} pull request(s) skipped.`);
        if (r.noTwin) summary.push(`- ${r.noTwin} comment(s) on a pull request or an issue without a twin skipped.`);
        for (const d of r.dead) summary.push(`- Dead link: GitHub #${d.number} (twin #${d.twin}): ${d.why}.`);
        for (const c of r.changes) summary.push(`- Planned: close GitHub #${c.number} as ${c.reason}: ${c.why}.`);
    } catch (err) {
        errors.push(`${repository}: ${redact(err.message, secrets)}`);
    }
    const cap = capped(planned, maxCloses);
    if (cap.over)
        summary.push(`**Over the cap:** ${cap.closes} closes planned, more than ${maxCloses}; nothing is written to GitHub.`);
    for (const e of errors) summary.push(`**Failed:** ${e}`);
    return { summary, errors, plan: { version: 1, changes: cap.changes } };
}

/** Run as the action's step: write the plan, the summary and the outputs. */
async function main() {
    const env = process.env;
    const secrets = secretValues(env);
    let outcome;
    try {
        outcome = await run(env);
    } catch (err) {
        console.log(`::error title=github issue sync::${redact(err.message, secrets)}`);
        outcome = { summary: [], errors: [err.message], plan: { version: 1, changes: [] } };
    }
    for (const line of outcome.errors) console.log(`::error title=github issue sync::${redact(line, secrets)}`);
    const path = join(env.RUNNER_TEMP || ".", "github-issue-sync-plan.json");
    writeFileSync(path, `${JSON.stringify(outcome.plan, null, 2)}\n`);
    const text = `${outcome.summary.join("\n")}\n`;
    console.log(text);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
    if (env.GITHUB_OUTPUT)
        appendFileSync(
            env.GITHUB_OUTPUT,
            `plan=${path}\nchanges=${outcome.plan.changes.length}\nfailed=${outcome.errors.length > 0}\n`,
        );
}

if (isEntryPoint(import.meta.url)) await main();
