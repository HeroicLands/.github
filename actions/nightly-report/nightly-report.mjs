/*
 * Copyright (c) 2026 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Report a night's checks as issues: one issue per failing check, kept open
 * until the check passes again.
 *
 * The reporter reads the `results.json` that `actions/nightly-checks` writes
 * and finds each check's open issue by its exact title,
 * `Nightly check failed: <repository>: <check>`. A failing check gets a new
 * issue, or a comment on the open one. A passing check closes its open issue
 * with a comment. A flaky check, which failed and then passed on a retry, gets
 * a comment on its open issue, or a line in the job summary when it has none;
 * it never files an issue.
 *
 * A new issue carries the labels `type/bug`, `area/tests` and
 * `flag/regression`, the check's command and result, its duration, the run's
 * link, the commits since the last green night and the last lines of its log.
 * The last green night is the latest successful run of the same workflow on
 * the default branch. Each issue and comment gives the check's duration, with
 * a warning when it is more than 1.5 times the median of the last seven green
 * nights. The durations of earlier nights come from the `nightly-check-result`
 * lines in their job logs; with fewer than three nights on record, no trend is
 * given.
 *
 * Only a scheduled or manual run on the default branch writes to the forge. A
 * pull-request run, a run on another branch or a run with `NIGHTLY_REPORT` set
 * to `false` writes the job summary alone. All requests go to the forge API at
 * `GITHUB_API_URL`; every link in an issue comes from the `html_url` the forge
 * returns, never from the runner's server address.
 * @module
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { ApiError, forgeOf, readAll, readOne, send } from "../lib/forge.mjs";
import { isEntryPoint } from "../lib/entry.mjs";
import { redact, secretValues } from "../lib/redact.mjs";
import { formatDuration, RESULT_MARKER } from "../nightly-checks/run-checks.mjs";

/** The labels every new issue carries. */
export const LABELS = ["type/bug", "area/tests", "flag/regression"];

/** How many earlier green nights the duration trend reads. */
export const HISTORY_NIGHTS = 7;

/** The fewest earlier durations a trend needs. */
export const MIN_HISTORY = 3;

/** A duration above this many times the median gets a warning. */
export const SLOW_FACTOR = 1.5;

/** The most commits listed in a range; the comparison link holds the rest. */
export const MAX_COMMITS = 20;

/** The name of the workflow step that runs the checks, whose job logs hold the results. */
export const RUN_STEP = "Run the nightly checks";

/**
 * The title that keys a check's issue.
 *
 * @param {string} repository `owner/repo`
 * @param {string} check
 * @returns {string}
 */
export function issueTitle(repository, check) {
    return `Nightly check failed: ${repository.split("/").pop()}: ${check}`;
}

/**
 * The median of a list of numbers, or `null` for an empty list.
 *
 * @param {readonly number[]} values
 * @returns {number | null}
 */
export function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The check results recorded in one job log.
 *
 * @param {string} text
 * @returns {Map<string, {result: string, seconds: number}>}
 */
export function parseResultLines(text) {
    const found = new Map();
    for (const line of String(text).split("\n")) {
        const at = line.indexOf(`${RESULT_MARKER} {`);
        if (at < 0) continue;
        try {
            const entry = JSON.parse(line.slice(at + RESULT_MARKER.length + 1).trim());
            if (typeof entry.name === "string" && Number.isFinite(entry.seconds)) {
                found.set(entry.name, { result: String(entry.result), seconds: entry.seconds });
            }
        } catch {
            // A line that only looks like a result is not one.
        }
    }
    return found;
}

/**
 * A check's duration against its history.
 *
 * @param {number} seconds tonight's duration
 * @param {readonly number[]} history the durations of earlier green nights
 * @returns {{seconds: number, median: number | null, samples: number, slow: boolean}}
 */
export function trendOf(seconds, history) {
    const samples = history.length;
    const mid = samples >= MIN_HISTORY ? median(history) : null;
    return { seconds, median: mid, samples, slow: mid !== null && seconds > SLOW_FACTOR * mid };
}

/**
 * The duration lines of an issue or comment.
 *
 * @param {ReturnType<typeof trendOf>} trend
 * @returns {string[]}
 */
export function trendLines(trend) {
    const lines = [`Duration: ${formatDuration(trend.seconds)}.`];
    if (trend.median === null) {
        lines.push(
            `No duration trend: fewer than ${MIN_HISTORY} earlier green nights are on record.`,
        );
        return lines;
    }
    const nights = `the last ${trend.samples} green nights`;
    lines.push(`The median of ${nights} is ${formatDuration(trend.median)}.`);
    if (trend.slow) {
        lines.push(
            `**Warning:** this run took more than ${SLOW_FACTOR} times the median of ${nights}.`,
        );
    }
    return lines;
}

/**
 * A fenced code block around text, with a fence longer than any backtick run
 * inside it.
 *
 * @param {string} text
 * @returns {string}
 */
export function fenced(text) {
    const longest = Math.max(0, ...[...String(text).matchAll(/`+/g)].map((m) => m[0].length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    return `${fence}text\n${text}\n${fence}`;
}

/**
 * The commit range section of an issue or comment.
 *
 * @param {object} range
 * @returns {string[]}
 */
export function rangeLines(range) {
    if (range.kind === "unknown")
        return [`The last green night could not be read: ${range.reason}.`];
    if (range.kind === "none") return ["No green night is on record, so there is no commit range."];
    if (range.kind === "same") {
        return [`The last green night ran on the same commit, ${range.head.slice(0, 10)}.`];
    }
    const lines = [
        `Commits since the last green night ([run](${range.greenUrl})): [${range.base.slice(0, 10)}...${range.head.slice(0, 10)}](${range.url})`,
    ];
    if (range.commits) {
        lines.push("");
        for (const commit of range.commits.slice(0, MAX_COMMITS)) {
            lines.push(`- ${commit.sha.slice(0, 10)} ${commit.subject}`);
        }
        if (range.total > MAX_COMMITS) {
            lines.push(`- and ${range.total - MAX_COMMITS} more in the comparison`);
        }
    }
    return lines;
}

/**
 * The table of facts about a check's run.
 *
 * @param {object} context
 * @param {object} entry the check's entry in `results.json`
 * @returns {string[]}
 */
function factLines(context, entry) {
    const code = (text) => `\`${String(text).replace(/`/g, "'").replace(/\|/g, "\\|")}\``;
    return [
        "| | |",
        "| --- | --- |",
        `| Command | ${code(entry.command)} |`,
        ...(entry.workingDirectory && entry.workingDirectory !== "."
            ? [`| Working directory | ${code(entry.workingDirectory)} |`]
            : []),
        `| Result | ${entry.outcome}, ${entry.attempts} ${entry.attempts === 1 ? "attempt" : "attempts"} |`,
        `| Run | ${context.runUrl} |`,
        `| Commit | ${context.commitUrl} |`,
    ];
}

/**
 * The log tail section, redacted again with the reporter's own secrets.
 *
 * @param {object} context
 * @param {object} entry
 * @returns {string[]}
 */
function tailLines(context, entry) {
    if (!entry.tail) return [];
    return ["", "### The last lines of the log", "", fenced(redact(entry.tail, context.secrets))];
}

/**
 * The body of a new issue for a failing check.
 *
 * @param {object} context
 * @param {object} entry
 * @returns {string}
 */
export function issueBody(context, entry) {
    return [
        `The nightly check **${entry.name}** failed in ${context.repository}. This issue stays open until the check passes again, and each failing night adds a comment.`,
        "",
        ...factLines(context, entry),
        "",
        ...trendLines(context.trend(entry)),
        "",
        ...rangeLines(context.range),
        ...tailLines(context, entry),
        "",
    ].join("\n");
}

/**
 * The comment for a check that failed again.
 *
 * @param {object} context
 * @param {object} entry
 * @returns {string}
 */
export function failedAgainComment(context, entry) {
    return [
        `The nightly check **${entry.name}** failed again.`,
        "",
        ...factLines(context, entry),
        "",
        ...trendLines(context.trend(entry)),
        "",
        ...rangeLines(context.range),
        ...tailLines(context, entry),
        "",
    ].join("\n");
}

/**
 * The comment for a check that failed and then passed on a retry.
 *
 * @param {object} context
 * @param {object} entry
 * @returns {string}
 */
export function flakyComment(context, entry) {
    return [
        `The nightly check **${entry.name}** was flaky: it ${entry.outcome} and then passed on attempt ${entry.attempts}. The issue stays open until a night passes on the first attempt.`,
        "",
        ...factLines(context, entry),
        "",
        ...trendLines(context.trend(entry)),
        ...tailLines(context, entry),
        "",
    ].join("\n");
}

/**
 * The comment that closes the issue of a check that passed.
 *
 * @param {object} context
 * @param {object} entry
 * @returns {string}
 */
export function passedComment(context, entry) {
    return [
        `The nightly check **${entry.name}** passed, so this issue is closed.`,
        "",
        `Run: ${context.runUrl}`,
        `Commit: ${context.commitUrl}`,
        "",
        ...trendLines(context.trend(entry)),
        "",
    ].join("\n");
}

/**
 * Whether a run's event and branch let it write issues, before the default
 * branch is known.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string | null} the reason it does not, or `null` when it may
 */
export function notReportingReason(env) {
    if ((env.NIGHTLY_REPORT ?? "true") !== "true") return "reporting is off for this run";
    const event = env.GITHUB_EVENT_NAME ?? "";
    if (event !== "schedule" && event !== "workflow_dispatch") {
        return event ? `a ${event} run reports in the job summary only` : "the run names no event";
    }
    return null;
}

/**
 * A text GET, for a job log.
 *
 * @returns {Promise<string>}
 */
async function readText(forge, path, token, options) {
    const res = await (options.fetch ?? globalThis.fetch)(`${forge.api}${path}`, {
        headers: { ...forge.headers(token), Accept: "text/plain, */*" },
    });
    if (!res.ok) throw new ApiError("GET", path, res.status, await res.text().catch(() => ""));
    return res.text();
}

/**
 * The run this job belongs to, the workflow file it runs, and the earlier green
 * runs of that workflow on the default branch, newest first.
 *
 * @returns {Promise<{run: any, green: any[], reason?: string}>}
 */
async function runsOf(forge, repository, runId, defaultBranch, token, options) {
    const run = await readOne(forge, `/repos/${repository}/actions/runs/${runId}`, token, options);
    const file = String(run.path ?? "")
        .split("@")[0]
        .split("/")
        .pop();
    if (!file) return { run, green: [], reason: "the run names no workflow file" };
    const query = new URLSearchParams({
        branch: defaultBranch,
        status: "success",
        per_page: "20",
        limit: "20",
    });
    const list = await readOne(
        forge,
        `/repos/${repository}/actions/workflows/${encodeURIComponent(file)}/runs?${query}`,
        token,
        options,
    );
    const green = (list.workflow_runs ?? [])
        .filter((r) => String(r.id) !== String(runId))
        .filter(
            (r) => r.conclusion === "success" && (r.head_branch ?? defaultBranch) === defaultBranch,
        )
        .sort((a, b) => Number(b.id) - Number(a.id));
    return { run, green };
}

/**
 * The commit range from the last green night to this run's commit.
 *
 * @returns {Promise<object>}
 */
async function rangeOf(forge, repository, repoUrl, green, head, token, options) {
    if (!green.length) return { kind: "none" };
    const base = green[0].head_sha;
    if (!base) return { kind: "unknown", reason: "the last green run names no commit" };
    if (base === head) return { kind: "same", head };
    const range = {
        kind: "range",
        base,
        head,
        url: `${repoUrl}/compare/${base}...${head}`,
        greenUrl: green[0].html_url,
    };
    try {
        const compare = await readOne(
            forge,
            `/repos/${repository}/compare/${base}...${head}`,
            token,
            options,
        );
        const commits = (compare.commits ?? []).map((c) => ({
            sha: String(c.sha),
            subject: String(c.commit?.message ?? "").split("\n")[0],
        }));
        // Newest first, the way a log reads.
        range.commits = commits.reverse();
        range.total = Number(compare.total_commits ?? commits.length);
    } catch {
        // The link alone still gives the range.
    }
    return range;
}

/**
 * The durations each check took on the earlier green nights.
 *
 * @returns {Promise<Map<string, number[]>>}
 */
async function historyOf(forge, repository, green, token, options, warn) {
    const history = new Map();
    for (const run of green.slice(0, HISTORY_NIGHTS)) {
        try {
            const { jobs = [] } = await readOne(
                forge,
                `/repos/${repository}/actions/runs/${run.id}/jobs`,
                token,
                options,
            );
            const marked = jobs.filter((job) =>
                (job.steps ?? []).some((step) => step.name === RUN_STEP),
            );
            const found = new Map();
            for (const job of marked.length ? marked : jobs) {
                const text = await readText(
                    forge,
                    `/repos/${repository}/actions/jobs/${job.id}/logs`,
                    token,
                    options,
                );
                for (const [name, entry] of parseResultLines(text)) found.set(name, entry);
            }
            for (const [name, entry] of found) {
                if (entry.result !== "pass" && entry.result !== "flaky") continue;
                if (!history.has(name)) history.set(name, []);
                history.get(name).push(entry.seconds);
            }
        } catch (err) {
            warn(`The durations of run ${run.id} could not be read: ${err.message}`);
        }
    }
    return history;
}

/**
 * The label ids a new issue carries on Gitea, or the names on GitHub.
 *
 * @returns {Promise<{labels: (number | string)[], missing: string[]}>}
 */
async function labelsFor(forge, repository, token, options) {
    if (forge.github) return { labels: [...LABELS], missing: [] };
    const owner = repository.split("/")[0];
    const known = new Map();
    try {
        for (const label of await readAll(forge, `/orgs/${owner}/labels`, token, options))
            known.set(label.name, label.id);
    } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err;
    }
    for (const label of await readAll(forge, `/repos/${repository}/labels`, token, options))
        known.set(label.name, label.id);
    return {
        labels: LABELS.filter((name) => known.has(name)).map((name) => known.get(name)),
        missing: LABELS.filter((name) => !known.has(name)),
    };
}

/**
 * Report the results: issues, comments and closures, and the summary lines.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{fetch?: typeof fetch, sleep?: (ms: number) => Promise<void>}} [options]
 * @returns {Promise<{summary: string[], errors: string[], warnings: string[], actions: object[]}>}
 */
export async function report(env, options = {}) {
    const summary = ["## Nightly report", ""];
    const errors = [];
    const warnings = [];
    const actions = [];
    const warn = (message) => warnings.push(message);
    const done = () => ({ summary, errors, warnings, actions });

    const path = env.NIGHTLY_RESULTS ?? "";
    if (!path || !existsSync(path)) {
        warn(
            "No results were written, so there is nothing to report. The step that runs the checks ended early; its log says why.",
        );
        summary.push("No results were written; nothing was reported.");
        return done();
    }
    const results = JSON.parse(readFileSync(path, "utf8"));
    const entries = [results.setup, ...(results.checks ?? [])].filter(Boolean);

    for (const entry of entries.filter((e) => e.result === "flaky")) {
        summary.push(
            `- **${entry.name}** was flaky: it ${entry.outcome} and then passed on attempt ${entry.attempts}.`,
        );
    }

    const skip = notReportingReason(env);
    if (skip) {
        summary.push(`No issues were written: ${skip}.`);
        return done();
    }
    const token = env.NIGHTLY_TOKEN ?? "";
    if (!token) {
        errors.push(
            "No issue token was passed: the caller hands RELEASE_BOT_TOKEN to the workflow by name.",
        );
        return done();
    }
    const repository = env.NIGHTLY_REPOSITORY || env.GITHUB_REPOSITORY || "";
    const forge = forgeOf(env);
    const repo = await readOne(forge, `/repos/${repository}`, token, options);
    const defaultBranch = repo.default_branch;
    if (env.GITHUB_REF !== `refs/heads/${defaultBranch}`) {
        summary.push(`No issues were written: only a run on ${defaultBranch} files them.`);
        return done();
    }
    const repoUrl = String(repo.html_url).replace(/\/+$/, "");
    const head = results.sha || env.GITHUB_SHA || "";

    let runUrl = `${repoUrl}/actions/runs/${env.GITHUB_RUN_ID}`;
    let range = { kind: "unknown", reason: "the run could not be read" };
    let history = new Map();
    try {
        const { run, green, reason } = await runsOf(
            forge,
            repository,
            env.GITHUB_RUN_ID,
            defaultBranch,
            token,
            options,
        );
        if (run.html_url) runUrl = run.html_url;
        if (reason) {
            range = { kind: "unknown", reason };
        } else {
            range = await rangeOf(forge, repository, repoUrl, green, head, token, options);
            history = await historyOf(forge, repository, green, token, options, warn);
        }
    } catch (err) {
        warn(`The run history could not be read: ${err.message}`);
    }

    const context = {
        repository,
        runUrl,
        commitUrl: head ? `[${head.slice(0, 10)}](${repoUrl}/commit/${head})` : "unknown",
        range,
        secrets: secretValues(env),
        trend: (entry) => trendOf(entry.seconds, history.get(entry.name) ?? []),
    };

    for (const entry of entries) {
        if (entry.result === "skipped") continue;
        const trend = context.trend(entry);
        if (trend.slow) {
            const line = `${entry.name} took ${formatDuration(entry.seconds)}, more than ${SLOW_FACTOR} times the median of the last ${trend.samples} green nights (${formatDuration(trend.median)}).`;
            warn(line);
            summary.push(`- **Warning:** ${line}`);
        }
    }

    const open = new Map();
    const issues = await readAll(
        forge,
        `/repos/${repository}/issues?state=open&type=issues`,
        token,
        options,
    );
    for (const issue of issues.filter((i) => !i.pull_request).sort((a, b) => a.number - b.number)) {
        if (!open.has(issue.title)) open.set(issue.title, issue);
    }

    let labels = null;
    for (const entry of entries) {
        if (entry.result === "skipped") continue;
        const title = issueTitle(repository, entry.name);
        const issue = open.get(title);
        try {
            if (entry.result === "fail" && issue) {
                await send(
                    forge,
                    "POST",
                    `/repos/${repository}/issues/${issue.number}/comments`,
                    token,
                    { body: failedAgainComment(context, entry) },
                    options,
                );
                actions.push({ check: entry.name, action: "commented", number: issue.number });
                summary.push(`- **${entry.name}** failed again: commented on #${issue.number}.`);
            } else if (entry.result === "fail") {
                if (!labels) {
                    try {
                        labels = await labelsFor(forge, repository, token, options);
                    } catch (err) {
                        warn(
                            `The labels could not be read, so the issue is filed without them: ${err.message}`,
                        );
                        labels = { labels: [], missing: [...LABELS] };
                    }
                    if (labels.missing.length)
                        warn(
                            `These labels do not exist on the forge: ${labels.missing.join(", ")}`,
                        );
                }
                const created = await send(
                    forge,
                    "POST",
                    `/repos/${repository}/issues`,
                    token,
                    { title, body: issueBody(context, entry), labels: labels.labels },
                    options,
                );
                actions.push({ check: entry.name, action: "filed", number: created?.number });
                summary.push(`- **${entry.name}** failed: filed #${created?.number}.`);
            } else if (entry.result === "flaky" && issue) {
                await send(
                    forge,
                    "POST",
                    `/repos/${repository}/issues/${issue.number}/comments`,
                    token,
                    { body: flakyComment(context, entry) },
                    options,
                );
                actions.push({ check: entry.name, action: "noted flaky", number: issue.number });
                summary.push(
                    `- **${entry.name}** was flaky: commented on #${issue.number}, which stays open.`,
                );
            } else if (entry.result === "pass" && issue) {
                await send(
                    forge,
                    "POST",
                    `/repos/${repository}/issues/${issue.number}/comments`,
                    token,
                    { body: passedComment(context, entry) },
                    options,
                );
                await send(
                    forge,
                    "PATCH",
                    `/repos/${repository}/issues/${issue.number}`,
                    token,
                    { state: "closed" },
                    options,
                );
                actions.push({ check: entry.name, action: "closed", number: issue.number });
                summary.push(`- **${entry.name}** passed: closed #${issue.number}.`);
            }
        } catch (err) {
            errors.push(`${entry.name}: ${redact(err.message, context.secrets)}`);
        }
    }
    if (!actions.length) summary.push("No issue needed a change.");
    return done();
}

/** Run as the action's step: annotate, write the summary, and fail on a write error. */
async function main() {
    const env = process.env;
    const secrets = secretValues(env);
    let outcome;
    try {
        outcome = await report(env);
    } catch (err) {
        console.log(`::error title=nightly report::${redact(err.message, secrets)}`);
        process.exitCode = 1;
        return;
    }
    for (const line of outcome.warnings)
        console.log(`::warning title=nightly report::${redact(line, secrets)}`);
    for (const line of outcome.errors)
        console.log(`::error title=nightly report::${redact(line, secrets)}`);
    const text = `${outcome.summary.join("\n")}\n`;
    console.log(text);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
    if (outcome.errors.length) process.exitCode = 1;
}

if (isEntryPoint(import.meta.url)) await main();
