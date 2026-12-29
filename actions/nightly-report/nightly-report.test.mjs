/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Runs the nightly reporter against a fake Gitea: an HTTP server that keeps
 * issues, comments, labels, Actions runs, job logs and comparisons in memory
 * and answers the endpoints the reporter calls the way Gitea does.
 *
 * @module
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import {
    fenced,
    gateFailed,
    gateFailedIn,
    issueTitle,
    LABELS,
    median,
    notReportingReason,
    parseResultLines,
    report,
    trendOf,
} from "./nightly-report.mjs";
import { parseState, REPORT_TITLE } from "./standing-report.mjs";

const REPO = "HeroicLands/demo";
const WEB = "https://git.example.org/HeroicLands/demo";
const TOKEN = "f00dfeedf00dfeedf00dfeedf00dfeedf00dfeed";
const HEAD = "c".repeat(40);
const GREEN = "b".repeat(40);
const OLDER = "a".repeat(40);
const RUN_ID = 900;

/** The in-memory forge. */
let forge;

function freshForge() {
    return {
        requests: [],
        failPost: false,
        failAssign: false,
        failIssues: false,
        failRepo: false,
        orgLabels: [
            { id: 1, name: "type/bug" },
            { id: 2, name: "area/tests" },
            { id: 3, name: "flag/regression" },
            { id: 4, name: "area/devops" },
            { id: 5, name: "type/task" },
            { id: 6, name: "nightly-report" },
        ],
        repoLabels: [],
        issues: [],
        comments: [],
        nextNumber: 50,
        runs: [
            {
                id: RUN_ID,
                path: "nightly.yml@refs/heads/main",
                head_sha: HEAD,
                head_branch: "main",
                conclusion: "",
                status: "running",
            },
            {
                id: 880,
                path: "nightly.yml@refs/heads/main",
                head_sha: GREEN,
                head_branch: "main",
                conclusion: "success",
                status: "completed",
            },
            {
                id: 870,
                path: "nightly.yml@refs/heads/main",
                head_sha: OLDER,
                head_branch: "main",
                conclusion: "success",
                status: "completed",
            },
            {
                id: 860,
                path: "nightly.yml@refs/heads/main",
                head_sha: OLDER,
                head_branch: "main",
                conclusion: "failure",
                status: "completed",
            },
            {
                id: 850,
                path: "nightly.yml@refs/heads/feature",
                head_sha: OLDER,
                head_branch: "feature",
                conclusion: "success",
                status: "completed",
            },
        ],
        // Run id to jobs; job id to log text.
        jobs: {},
        logs: {},
        compare: {
            [`${GREEN}...${HEAD}`]: {
                total_commits: 2,
                commits: [
                    { sha: "d".repeat(40), commit: { message: "Older change\n\nbody" } },
                    { sha: "e".repeat(40), commit: { message: "Newer change" } },
                ],
            },
        },
    };
}

/** A Gitea job log line carrying a check result, as the runner prints it. */
const logLine = (name, seconds, result = "pass") =>
    `2026-12-20T08:20:00.0000000Z nightly-check-result ${JSON.stringify({ name, result, seconds, attempts: 1 })}`;

/** Gives a green run a job whose log records the given check durations. */
function history(runId, durations) {
    const jobId = runId * 10;
    forge.jobs[runId] = [
        {
            id: jobId,
            name: "Nightly checks",
            steps: [{ name: "Checkout" }, { name: "Run the nightly checks" }],
        },
        { id: jobId + 1, name: "Other job", steps: [{ name: "Something else" }] },
    ];
    forge.logs[jobId] = [
        "2026-12-20T08:00:00.0000000Z ::group::Tests",
        ...Object.entries(durations).map(([n, s]) => logLine(n, s)),
    ].join("\n");
    forge.logs[jobId + 1] = logLine("Tests", 99999);
}

function json(res, status, body, headers = {}) {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(body));
}

function handle(req, res, body) {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname.replace(/^\/api\/v1/, "");
    forge.requests.push({
        method: req.method,
        path,
        query: url.search,
        body: body ? JSON.parse(body) : null,
        auth: req.headers.authorization,
    });
    const page = Number(url.searchParams.get("page") ?? 1);
    const list = (items) =>
        json(res, 200, page === 1 ? items : [], { "X-Total-Count": String(items.length) });
    let m;
    if (req.method === "GET" && path === `/repos/${REPO}` && forge.failRepo)
        return json(res, 500, { message: "unavailable" });
    if (req.method === "GET" && path === `/repos/${REPO}`)
        return json(res, 200, { default_branch: "main", html_url: WEB });
    if (req.method === "GET" && path === "/orgs/HeroicLands/labels") return list(forge.orgLabels);
    if (req.method === "GET" && path === `/repos/${REPO}/labels`) return list(forge.repoLabels);
    if (req.method === "GET" && path === `/repos/${REPO}/issues`) {
        if (forge.failIssues) return json(res, 500, { message: `unavailable ${TOKEN}` });
        assert.equal(url.searchParams.get("state"), "open");
        return list(forge.issues.filter((i) => i.state === "open"));
    }
    if (
        (m = path.match(/^\/repos\/HeroicLands\/demo\/actions\/runs\/(\d+)$/)) &&
        req.method === "GET"
    ) {
        const run = forge.runs.find((r) => r.id === Number(m[1]));
        return run
            ? json(res, 200, { ...run, html_url: `${WEB}/actions/runs/${run.id}` })
            : json(res, 404, { message: "not found" });
    }
    if (
        (m = path.match(/^\/repos\/HeroicLands\/demo\/actions\/workflows\/([^/]+)\/runs$/)) &&
        req.method === "GET"
    ) {
        const file = decodeURIComponent(m[1]);
        const status = url.searchParams.get("status");
        const branch = url.searchParams.get("branch");
        const runs = forge.runs
            .filter((r) => r.path.startsWith(`${file}@`))
            .filter((r) => !status || r.conclusion === status)
            .filter((r) => !branch || r.head_branch === branch)
            .map((r) => ({ ...r, html_url: `${WEB}/actions/runs/${r.id}` }));
        return json(res, 200, { workflow_runs: runs, total_count: runs.length });
    }
    if (
        (m = path.match(/^\/repos\/HeroicLands\/demo\/actions\/runs\/(\d+)\/jobs$/)) &&
        req.method === "GET"
    ) {
        const jobs = forge.jobs[m[1]];
        return jobs
            ? json(res, 200, { jobs, total_count: jobs.length })
            : json(res, 404, { message: "no jobs" });
    }
    if (
        (m = path.match(/^\/repos\/HeroicLands\/demo\/actions\/jobs\/(\d+)\/logs$/)) &&
        req.method === "GET"
    ) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        return res.end(forge.logs[m[1]] ?? "");
    }
    if ((m = path.match(/^\/repos\/HeroicLands\/demo\/compare\/(.+)$/)) && req.method === "GET") {
        const found = forge.compare[m[1]];
        return found ? json(res, 200, found) : json(res, 404, { message: "no compare" });
    }
    if (req.method === "POST" && path === `/repos/${REPO}/issues`) {
        if (forge.failPost) return json(res, 500, { message: `refused ${TOKEN}` });
        const parsed = JSON.parse(body);
        assert.ok(
            parsed.labels.every((l) => Number.isInteger(l)),
            "Gitea takes label ids",
        );
        const issue = {
            number: forge.nextNumber++,
            state: "open",
            title: parsed.title,
            body: parsed.body,
            labels: parsed.labels,
        };
        forge.issues.push(issue);
        return json(res, 201, issue);
    }
    if (
        (m = path.match(/^\/repos\/HeroicLands\/demo\/issues\/(\d+)\/comments$/)) &&
        req.method === "POST"
    ) {
        if (forge.failPost) return json(res, 500, { message: "refused" });
        forge.comments.push({ issue: Number(m[1]), body: JSON.parse(body).body });
        return json(res, 201, { id: forge.comments.length });
    }
    if ((m = path.match(/^\/repos\/HeroicLands\/demo\/issues\/(\d+)$/)) && req.method === "PATCH") {
        const issue = forge.issues.find((i) => i.number === Number(m[1]));
        const fields = JSON.parse(body);
        if (fields.assignees) {
            if (forge.failAssign) return json(res, 422, { message: "no such user" });
            issue.assignees = fields.assignees.map((login) => ({ login }));
        }
        if (fields.state) issue.state = fields.state;
        if (fields.body !== undefined) issue.body = fields.body;
        return json(res, 201, issue);
    }
    return json(res, 404, { message: `no route ${req.method} ${path}` });
}

let server;
let api;
before(async () => {
    server = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
            try {
                handle(req, res, body);
            } catch (err) {
                json(res, 599, { message: err.message });
            }
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    api = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

const scratch = mkdtempSync(join(tmpdir(), "nightly-report-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

beforeEach(() => {
    forge = freshForge();
});

/** A check entry as the runner writes it. */
function entry(name, result, extra = {}) {
    return {
        name,
        command: `npm run ${name.toLowerCase()}`,
        workingDirectory: ".",
        timeoutMinutes: 120,
        result,
        attempts: result === "pass" ? 1 : 2,
        seconds: 600,
        outcome: result === "pass" ? "passed" : "failed (exit 1)",
        tail: result === "pass" ? "" : "AssertionError: expected 1\n    at test.mjs:3",
        ...extra,
    };
}

let files = 0;

/** A report check entry as the runner writes it. */
function reportEntry(name, findings, extra = {}) {
    return {
        name,
        command: `node check-${name.toLowerCase()}.mjs`,
        workingDirectory: ".",
        timeoutMinutes: 120,
        kind: "report",
        result: "report",
        attempts: 1,
        seconds: 30,
        outcome: `${findings.length} ${findings.length === 1 ? "finding" : "findings"}`,
        tail: "",
        findings,
        findingsTotal: findings.length,
        ...extra,
    };
}

/** Reports the given entries as a scheduled night on main. */
function night(checks, env = {}, setup = null, startedAt = "2026-12-24T08:15:00.000Z") {
    const path = join(scratch, `results-${++files}.json`);
    writeFileSync(
        path,
        JSON.stringify({ version: 1, startedAt, sha: HEAD, retry: 1, setup, checks }),
    );
    return report({
        GITHUB_SERVER_URL: api,
        GITHUB_API_URL: `${api}/api/v1`,
        GITHUB_REPOSITORY: REPO,
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: HEAD,
        GITHUB_RUN_ID: String(RUN_ID),
        NIGHTLY_TOKEN: TOKEN,
        NIGHTLY_RESULTS: path,
        ...env,
    });
}

const writes = () => forge.requests.filter((r) => r.method !== "GET");

describe("titles and arithmetic", () => {
    test("the title keys on the repository name and the check name", () => {
        assert.equal(
            issueTitle("HeroicLands/package-build", "Tests"),
            "Nightly check failed: package-build: Tests",
        );
    });

    test("the median of an odd and an even list, and of none", () => {
        assert.equal(median([3, 1, 2]), 2);
        assert.equal(median([4, 1, 3, 2]), 2.5);
        assert.equal(median([]), null);
    });

    test("a trend needs three nights and warns above 1.5 times the median", () => {
        assert.deepEqual(trendOf(500, [100, 200]), {
            seconds: 500,
            median: null,
            samples: 2,
            slow: false,
        });
        assert.equal(trendOf(301, [200, 200, 200]).slow, true);
        assert.equal(trendOf(300, [200, 200, 200]).slow, false);
    });

    test("result lines are read from a job log, and a broken one is skipped", () => {
        const found = parseResultLines(
            [
                logLine("Tests", 12),
                "nightly-check-result {broken",
                "noise",
                logLine("Fonts", 30, "fail"),
            ].join("\n"),
        );
        assert.deepEqual(
            [...found],
            [
                ["Tests", { result: "pass", seconds: 12 }],
                ["Fonts", { result: "fail", seconds: 30 }],
            ],
        );
    });

    test("a fence is longer than any backtick run in the text", () => {
        assert.equal(fenced("plain"), "```text\nplain\n```");
        assert.equal(fenced("has ``` inside"), "````text\nhas ``` inside\n````");
    });

    test("only a scheduled or manual run with reporting on may write", () => {
        assert.equal(notReportingReason({ GITHUB_EVENT_NAME: "schedule" }), null);
        assert.equal(notReportingReason({ GITHUB_EVENT_NAME: "workflow_dispatch" }), null);
        assert.match(notReportingReason({ GITHUB_EVENT_NAME: "pull_request" }), /pull_request run/);
        assert.match(
            notReportingReason({ GITHUB_EVENT_NAME: "schedule", NIGHTLY_REPORT: "false" }),
            /off/,
        );
    });
});

describe("a failing check", () => {
    test("files one issue with the labels, the run, the range and the log tail", async () => {
        const outcome = await night([entry("Tests", "fail"), entry("Fonts", "pass")]);
        assert.deepEqual(outcome.errors, []);
        assert.equal(forge.issues.length, 1);
        const [issue] = forge.issues;
        assert.equal(issue.title, "Nightly check failed: demo: Tests");
        assert.deepEqual(issue.labels, [1, 2, 3]);
        assert.match(issue.body, /\| Command \| `npm run tests` \|/);
        assert.match(issue.body, /\| Result \| failed \(exit 1\), 2 attempts \|/);
        assert.ok(issue.body.includes(`| Run | ${WEB}/actions/runs/${RUN_ID} |`));
        assert.ok(issue.body.includes(`[${HEAD.slice(0, 10)}](${WEB}/commit/${HEAD})`));
        assert.ok(
            issue.body.includes(`(${WEB}/compare/${GREEN}...${HEAD})`),
            "the comparison starts at the last green night",
        );
        assert.ok(issue.body.includes(`([run](${WEB}/actions/runs/880))`));
        assert.ok(
            issue.body.indexOf("Newer change") < issue.body.indexOf("Older change"),
            "newest commit first",
        );
        assert.match(issue.body, /```text\nAssertionError: expected 1\n {4}at test\.mjs:3\n```/);
        assert.match(issue.body, /Duration: 10m 0s\./);
        assert.deepEqual(outcome.actions, [{ check: "Tests", action: "filed", number: 50 }]);
        assert.ok(outcome.summary.includes("- **Tests** failed: filed #50."));
    });

    test("comments on the open issue the next night instead of filing another", async () => {
        forge.issues.push({ number: 7, state: "open", title: "Nightly check failed: demo: Tests" });
        await night([entry("Tests", "fail")]);
        assert.equal(forge.issues.length, 1);
        assert.equal(forge.comments.length, 1);
        assert.equal(forge.comments[0].issue, 7);
        assert.match(forge.comments[0].body, /failed again/);
        assert.match(forge.comments[0].body, /AssertionError/);
        assert.ok(!writes().some((r) => r.method === "PATCH"));
    });

    test("matches the exact title only, and never a pull request or a closed issue", async () => {
        forge.issues.push(
            { number: 1, state: "open", title: "Nightly check failed: demo: Tests (old)" },
            { number: 2, state: "open", title: "Nightly check failed: other: Tests" },
            {
                number: 3,
                state: "open",
                title: "Nightly check failed: demo: Tests",
                pull_request: {},
            },
            { number: 4, state: "closed", title: "Nightly check failed: demo: Tests" },
        );
        await night([entry("Tests", "fail")]);
        assert.equal(forge.comments.length, 0);
        assert.equal(forge.issues.at(-1).number, 50);
    });

    test("a failing setup is filed under the name Setup and skipped checks are left alone", async () => {
        forge.issues.push({ number: 9, state: "open", title: "Nightly check failed: demo: Tests" });
        await night(
            [entry("Tests", "skipped", { attempts: 0, tail: "" })],
            {},
            entry("Setup", "fail", { command: "npm ci" }),
        );
        assert.equal(forge.issues.at(-1).title, "Nightly check failed: demo: Setup");
        assert.equal(forge.comments.length, 0);
        assert.equal(forge.issues[0].state, "open");
    });

    test("a missing label is reported and the issue is filed with the others", async () => {
        forge.orgLabels = forge.orgLabels.filter((l) => l.name !== "flag/regression");
        forge.repoLabels = [{ id: 30, name: "area/tests" }];
        const outcome = await night([entry("Tests", "fail")]);
        assert.deepEqual(forge.issues[0].labels, [1, 30]);
        assert.ok(
            outcome.warnings.some(
                (w) => w === "These labels do not exist on the forge: flag/regression",
            ),
        );
    });

    test("the log tail and every error are redacted, and the token goes only in the header", async () => {
        const tail = `token=${TOKEN}\nraw ${TOKEN}\nkey ghp_${"z".repeat(36)}`;
        await night([entry("Tests", "fail", { tail })]);
        const body = forge.issues[0].body;
        assert.ok(!body.includes(TOKEN));
        assert.ok(!body.includes("ghp_"));
        assert.match(body, /token=\[REDACTED\]\nraw \[REDACTED\]\nkey \[REDACTED\]/);
        assert.ok(forge.requests.every((r) => r.auth === `Bearer ${TOKEN}`));
        assert.ok(forge.requests.every((r) => !JSON.stringify(r.body ?? "").includes(TOKEN)));

        forge.failPost = true;
        const outcome = await night([entry("Fonts", "fail")]);
        assert.equal(outcome.errors.length, 1);
        assert.ok(!outcome.errors[0].includes(TOKEN));
        assert.match(outcome.errors[0], /^Fonts: POST .* failed: 500/);
    });
});

describe("a passing or flaky check", () => {
    test("a pass comments on the open issue and closes it", async () => {
        forge.issues.push({
            number: 12,
            state: "open",
            title: "Nightly check failed: demo: Tests",
        });
        const outcome = await night([entry("Tests", "pass")]);
        assert.equal(forge.comments[0].issue, 12);
        assert.match(forge.comments[0].body, /passed, so this issue is closed/);
        assert.equal(forge.issues[0].state, "closed");
        assert.deepEqual(outcome.actions, [{ check: "Tests", action: "closed", number: 12 }]);
    });

    test("a pass with no open issue writes nothing", async () => {
        const outcome = await night([entry("Tests", "pass")]);
        assert.deepEqual(writes(), []);
        assert.ok(outcome.summary.includes("No issue needed a change."));
    });

    test("a flaky check is noted on its open issue, which stays open", async () => {
        forge.issues.push({
            number: 13,
            state: "open",
            title: "Nightly check failed: demo: Tests",
        });
        await night([entry("Tests", "flaky")]);
        assert.equal(forge.comments.length, 1);
        assert.match(
            forge.comments[0].body,
            /was flaky: it failed \(exit 1\) and then passed on attempt 2/,
        );
        assert.equal(forge.issues[0].state, "open");
    });

    test("a flaky check with no issue goes in the summary and files nothing", async () => {
        const outcome = await night([entry("Tests", "flaky")]);
        assert.deepEqual(writes(), []);
        assert.ok(outcome.summary.some((l) => l.startsWith("- **Tests** was flaky")));
    });
});

describe("the commit range", () => {
    test("names the same commit when the last green night ran on it", async () => {
        forge.runs.find((r) => r.id === 880).head_sha = HEAD;
        await night([entry("Tests", "fail")]);
        assert.match(
            forge.issues[0].body,
            /The last green night ran on the same commit, cccccccccc\./,
        );
    });

    test("says so when no green night is on record", async () => {
        forge.runs = forge.runs.filter(
            (r) => r.conclusion !== "success" || r.head_branch !== "main",
        );
        await night([entry("Tests", "fail")]);
        assert.match(forge.issues[0].body, /No green night is on record/);
    });

    test("keeps the link when the comparison cannot be read", async () => {
        forge.compare = {};
        await night([entry("Tests", "fail")]);
        assert.ok(forge.issues[0].body.includes(`(${WEB}/compare/${GREEN}...${HEAD})`));
        assert.ok(!forge.issues[0].body.includes("Newer change"));
    });
});

describe("the duration trend", () => {
    test("warns when a check takes more than 1.5 times the median of the green nights", async () => {
        forge.runs.push(
            {
                id: 840,
                path: "nightly.yml@refs/heads/main",
                head_sha: OLDER,
                head_branch: "main",
                conclusion: "success",
            },
            {
                id: 830,
                path: "nightly.yml@refs/heads/main",
                head_sha: OLDER,
                head_branch: "main",
                conclusion: "success",
            },
        );
        history(880, { Tests: 300, Fonts: 100 });
        history(870, { Tests: 360 });
        history(840, { Tests: 420 });
        history(830, { Tests: 400 });
        forge.issues.push({
            number: 21,
            state: "open",
            title: "Nightly check failed: demo: Tests",
        });
        const outcome = await night([entry("Tests", "fail", { seconds: 700 })]);
        const body = forge.comments[0].body;
        assert.match(body, /Duration: 11m 40s\./);
        assert.match(body, /The median of the last 4 green nights is 6m 20s\./);
        assert.match(body, /\*\*Warning:\*\* this run took more than 1\.5 times the median/);
        assert.ok(outcome.summary.some((l) => l.startsWith("- **Warning:** Tests took 11m 40s")));
        // Only the job that runs the checks is read, so the other job's line is not counted.
        assert.ok(!forge.requests.some((r) => r.path.endsWith("/actions/jobs/8801/logs")));
    });

    test("gives no trend with fewer than three green nights", async () => {
        history(880, { Tests: 300 });
        await night([entry("Tests", "fail")]);
        assert.match(forge.issues[0].body, /No duration trend: fewer than 3 earlier green nights/);
    });

    test("an unreadable history is a warning and the report still goes out", async () => {
        const outcome = await night([entry("Tests", "fail")]);
        assert.ok(outcome.warnings.some((w) => /durations of run 880 could not be read/.test(w)));
        assert.equal(forge.issues.length, 1);
    });
});

describe("when the reporter writes nothing", () => {
    test("a pull-request run reports in the summary and calls no API", async () => {
        const outcome = await night([entry("Tests", "fail")], {
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_REF: "refs/pull/4/merge",
        });
        assert.deepEqual(forge.requests, []);
        assert.ok(
            outcome.summary.some((l) => /No issues were written: a pull_request run/.test(l)),
        );
    });

    test("a manual run on another branch writes nothing", async () => {
        const outcome = await night([entry("Tests", "fail")], {
            GITHUB_EVENT_NAME: "workflow_dispatch",
            GITHUB_REF: "refs/heads/feature",
        });
        assert.deepEqual(writes(), []);
        assert.ok(outcome.summary.some((l) => /only a run on main/.test(l)));
    });

    test("a scheduled run without a token is an error when a gate failed", async () => {
        const outcome = await night([entry("Tests", "fail")], { NIGHTLY_TOKEN: "" });
        assert.match(outcome.errors[0], /No issue token/);
        assert.deepEqual(forge.requests, []);
    });

    test("a missing token is a warning when every gate passed or every check reports", async () => {
        for (const checks of [
            [entry("Tests", "pass"), reportEntry("References", ["x"])],
            [reportEntry("References", ["x"])],
        ]) {
            const outcome = await night(checks, { NIGHTLY_TOKEN: "" });
            assert.deepEqual(outcome.errors, []);
            assert.match(outcome.warnings[0], /No issue token/);
        }
        assert.deepEqual(forge.requests, []);
    });

    test("an unreadable repository or issue list is a warning unless a gate failed", async () => {
        forge.failRepo = true;
        const repo = await night([reportEntry("References", ["x"]), entry("Tests", "pass")]);
        assert.deepEqual(repo.errors, []);
        assert.ok(repo.warnings.some((w) => /^The repository could not be read/.test(w)));
        const repoGate = await night([entry("Tests", "fail")]);
        assert.match(repoGate.errors[0], /^The repository could not be read/);

        forge.failRepo = false;
        forge.failIssues = true;
        const issues = await night([reportEntry("References", ["x"])]);
        assert.deepEqual(issues.errors, []);
        const line = issues.warnings.find((w) => /^The open issues could not be read/.test(w));
        assert.ok(line);
        assert.ok(!line.includes(TOKEN));
        const issuesGate = await night([reportEntry("References", ["x"]), entry("Tests", "fail")]);
        assert.match(issuesGate.errors[0], /^The open issues could not be read/);
        assert.deepEqual(writes(), []);
    });

    test("a failed setup or gate counts as a gate failure; a report check never does", () => {
        assert.equal(gateFailed([entry("Setup", "fail")]), true);
        assert.equal(gateFailed([reportEntry("References", ["x"]), entry("Tests", "pass")]), false);
        assert.equal(gateFailedIn({ NIGHTLY_RESULTS: join(scratch, "absent.json") }), true);
    });

    test("missing results are a warning, not a failure", async () => {
        const outcome = await report({
            NIGHTLY_RESULTS: join(scratch, "absent.json"),
            GITHUB_EVENT_NAME: "schedule",
        });
        assert.deepEqual(outcome.errors, []);
        assert.match(outcome.warnings[0], /No results were written/);
    });
});

describe("report checks", () => {
    const reportIssue = () => forge.issues.find((i) => i.title === REPORT_TITLE);

    test("the first night files the report issue with its labels and no new marks", async () => {
        const outcome = await night([
            reportEntry("References", [
                "a.md refers to missing-item",
                "b.md refers to @someone #4",
            ]),
            entry("Tests", "pass"),
        ]);
        assert.deepEqual(outcome.errors, []);
        assert.equal(forge.issues.length, 1);
        const issue = reportIssue();
        assert.deepEqual(issue.labels, [5, 2, 6]);
        assert.match(
            issue.body,
            /## References\n\n2 findings\. None is marked new, because no earlier night/,
        );
        assert.ok(issue.body.includes("- `a.md refers to missing-item`"));
        assert.ok(
            issue.body.includes("- `b.md refers to @someone #4`"),
            "a finding is a code span",
        );
        assert.ok(issue.body.includes(`Run: ${WEB}/actions/runs/${RUN_ID}`));
        assert.match(
            issue.body,
            new RegExp(
                `\\| 2026-12-24 \\| \\[run\\]\\(${WEB}/actions/runs/${RUN_ID}\\) \\| 2 \\| not known \\| 0 \\|`,
            ),
        );
        assert.ok(!issue.assignees, "no assignee is configured");
        assert.ok(outcome.actions.some((a) => a.check === REPORT_TITLE && a.action === "filed"));
        assert.ok(outcome.summary.includes("- **References** reported 2 findings."));
    });

    test("the next night replaces the body, marks the new findings and strikes the resolved", async () => {
        await night(
            [reportEntry("References", ["old one", "kept one"])],
            {},
            null,
            "2026-12-23T08:15:00Z",
        );
        const number = reportIssue().number;
        const outcome = await night([reportEntry("References", ["kept one", "fresh one"])]);
        assert.equal(forge.issues.length, 1, "the same issue is updated");
        assert.equal(forge.comments.length, 0);
        const issue = reportIssue();
        assert.equal(issue.number, number);
        assert.equal(issue.state, "open");
        assert.match(issue.body, /2 findings, 1 new since the last night\./);
        assert.ok(
            issue.body.indexOf("- **new** `fresh one`") < issue.body.indexOf("- `kept one`"),
            "new findings come first",
        );
        assert.match(issue.body, /Resolved since the last night:\n\n- ~~`old one`~~/);
        const rows = issue.body.match(/^\| 2026-12-2\d .*$/gm);
        assert.deepEqual(
            rows.map((r) => r.replace(/\[run\]\([^)]*\)/, "run")),
            ["| 2026-12-24 | run | 2 | 1 | 1 |", "| 2026-12-23 | run | 2 | not known | 0 |"],
        );
        assert.ok(outcome.actions.some((a) => a.action === "updated" && a.number === number));
        assert.ok(!writes().some((r) => r.body?.state), "the report issue is never closed");
    });

    test("a night without findings writes No findings and keeps seven nights", async () => {
        for (let day = 10; day < 19; day++) {
            await night(
                [reportEntry("References", [`finding ${day}`])],
                {},
                null,
                `2026-12-${day}T08:00:00Z`,
            );
        }
        await night([reportEntry("References", [])]);
        const body = reportIssue().body;
        assert.match(body, /Commit: .*\n\nNo findings\.\n\n## References\n\nNo findings\./);
        assert.match(body, /Resolved since the last night:\n\n- ~~`finding 18`~~/);
        const rows = body.match(/^\| 2026-12-\d\d .*$/gm);
        assert.equal(rows.length, 7);
        assert.match(rows[0], /^\| 2026-12-24 /);
        assert.match(rows[6], /^\| 2026-12-13 /);
    });

    test("a long list is cut with a count and the run link", async () => {
        const many = Array.from({ length: 60 }, (_, i) => `finding ${i}`);
        await night([reportEntry("References", many.slice(0, 55), { findingsTotal: 60 })]);
        const body = reportIssue().body;
        assert.equal((body.match(/^- `finding/gm) ?? []).length, 50);
        assert.ok(body.includes(`- and 10 more in the run log: ${WEB}/actions/runs/${RUN_ID}`));
        assert.equal(parseState(body).checks.References.complete, false);
    });

    test("an open report issue is assigned to the configured login, once", async () => {
        await night([reportEntry("References", ["x"])], { NIGHTLY_REPORT_ASSIGNEE: "toasty" });
        assert.deepEqual(reportIssue().assignees, [{ login: "toasty" }]);
        const before = writes().length;
        await night([reportEntry("References", ["x"])], { NIGHTLY_REPORT_ASSIGNEE: "toasty" });
        const after = writes().slice(before);
        assert.equal(after.length, 1, "only the body is written once the login is assigned");
    });

    test("a failed assignment or write is a warning and the job does not fail", async () => {
        forge.failAssign = true;
        const assigned = await night([reportEntry("References", ["x"])], {
            NIGHTLY_REPORT_ASSIGNEE: "nobody",
        });
        assert.deepEqual(assigned.errors, []);
        assert.ok(assigned.warnings.some((w) => /could not be assigned to nobody/.test(w)));
        assert.ok(reportIssue());

        forge.issues = [];
        forge.failPost = true;
        const failed = await night([reportEntry("References", ["x"])]);
        assert.deepEqual(failed.errors, []);
        assert.ok(
            failed.warnings.some((w) => /^The report issue could not be written: POST/.test(w)),
        );
        assert.ok(failed.warnings.every((w) => !w.includes(TOKEN)));
    });

    test("a failing gate check still files its issue beside the report", async () => {
        await night([reportEntry("References", ["x"]), entry("Tests", "fail")]);
        assert.deepEqual(forge.issues.map((i) => i.title).sort(), [
            "Nightly check failed: demo: Tests",
            REPORT_TITLE,
        ]);
    });

    test("a pull-request run lists the findings in the summary and writes nothing", async () => {
        const outcome = await night([reportEntry("References", ["x"])], {
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_REF: "refs/pull/4/merge",
        });
        assert.deepEqual(forge.requests, []);
        assert.ok(outcome.summary.includes("- **References** reported 1 finding."));
    });

    test("a night whose setup failed leaves the report issue as it was", async () => {
        const outcome = await night(
            [reportEntry("References", [], { result: "skipped", attempts: 0 })],
            {},
            entry("Setup", "fail", { command: "npm ci" }),
        );
        assert.ok(!reportIssue());
        assert.ok(
            outcome.summary.includes(
                "- No report check ran, so the report issue is left as it was.",
            ),
        );
    });
});

test("the labels are the three the work queue reads", () => {
    assert.deepEqual(LABELS, ["type/bug", "area/tests", "flag/regression"]);
});
