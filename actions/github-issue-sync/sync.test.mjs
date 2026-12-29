/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Runs the GitHub issue sync and the close step against an in-memory GitHub
 * and an in-memory Gitea (see `fake-apis.mjs`). Nothing reaches a real host.
 *
 * @module
 */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import * as writer from "../github-issue-close/github-write.mjs";
import { apply } from "../github-issue-close/close-issues.mjs";
import { FORGE_ENV, fakeApis, GITHUB_HOST } from "./fake-apis.mjs";
import { backfillPending, isBackfillComplete, parseCommentMarker, parseIssueMarker, parseSince, sinceOf, STATE_TITLE } from "./markers.mjs";
import { closeReason, parseMaxCloses } from "./plan.mjs";
import { run } from "./sync.mjs";

const REPO = "HeroicLands/thalorna";
const FORGE_TOKEN = "f00dfeedf00dfeedf00dfeedf00dfeedf00dfeed";
const READ_TOKEN = "github_pat_readonlyreadonlyreadonly0001";
const WRITE_TOKEN = "github_pat_issueswriteissueswrite00002";
const T0 = "2026-12-24T10:00:00Z";
const T1 = "2026-12-24T11:00:00Z";
const T2 = "2026-12-24T12:00:00Z";

/** @type {ReturnType<typeof fakeApis>} */
let api;
beforeEach(() => {
    api = fakeApis(REPO);
});

const syncOnce = (extra = {}) =>
    run(
        {
            ...FORGE_ENV,
            GITHUB_REPOSITORY: REPO,
            SYNC_FORGE_TOKEN: FORGE_TOKEN,
            SYNC_GITHUB_READ_TOKEN: READ_TOKEN,
            ...extra,
        },
        { fetch: api.fetch, now: () => new Date(T2) },
    );

const applyPlan = (plan, maxCloses = 25) =>
    apply(plan, { repository: REPO, token: WRITE_TOKEN, maxCloses, fetch: api.fetch });

/** One scheduled run: the import, then the close step on its plan. */
async function cycle() {
    const sync = await syncOnce();
    const close = await applyPlan(sync.plan);
    return { sync, close };
}

function ghIssue(number, extra = {}) {
    return {
        id: 7000 + number,
        node_id: `I_${number}`,
        number,
        title: `Issue ${number}`,
        body: `Body of ${number}`,
        user: { login: "reader1", type: "User" },
        labels: [],
        state: "open",
        state_reason: null,
        comments: 0,
        created_at: T0,
        updated_at: T0,
        closed_at: null,
        ...extra,
    };
}

function ghComment(id, issue, extra = {}) {
    return {
        id,
        node_id: `IC_${id}`,
        issue,
        body: `Comment ${id}`,
        user: { login: "reader2", type: "User" },
        created_at: T0,
        updated_at: T0,
        ...extra,
    };
}

const twins = () => api.forge.issues.filter((i) => parseIssueMarker(i.body));
const twinOf = (n) => twins().find((i) => parseIssueMarker(i.body).number === n);
/** The comments imported from GitHub to a twin. */
const commentsOn = (twin) => api.forge.comments.filter((c) => c.issue === twin.number && parseCommentMarker(c.body) !== null);
/** The completion comments on a twin. */
const completionsOn = (twin) => api.forge.comments.filter((c) => c.issue === twin.number && isBackfillComplete(c.body));
const githubWrites = () => api.requests.filter((r) => r.host === GITHUB_HOST && r.method !== "GET");
const forgeWrites = () => api.requests.filter((r) => r.host !== GITHUB_HOST && r.method !== "GET");

describe("import", () => {
    test("a new GitHub issue and its comments are imported once, exactly as written, and a rerun imports nothing", async () => {
        const body = "Steps:\n1. open the map\n\n<b>raw html</b> and a token-like ghp_abcdefghijklmnopqrstuvwxyz0123456789 stay";
        api.github.issues.push(ghIssue(12, { title: "Map  page: 404 <script>", body }));
        api.github.comments.push(ghComment(501, 12, { body: "Still broken\r\n**today**" }));
        api.github.comments.push(ghComment(502, 12, { created_at: T1, updated_at: T1 }));

        const first = await cycle();
        assert.deepEqual(first.sync.errors, []);
        const twin = twinOf(12);
        assert.equal(twins().length, 1);
        assert.equal(twin.title, "Map  page: 404 <script>");
        assert.ok(twin.body.startsWith(`<!-- github-issue: ${REPO}#12 -->\n`));
        assert.match(twin.body, /Reported on GitHub by @reader1: https:\/\/github\.com\/HeroicLands\/thalorna\/issues\/12/);
        assert.ok(twin.body.endsWith(`\n---\n\n${body}`), "the body is kept exactly");
        assert.deepEqual(twin.labels.map((l) => l.name), ["source/github"]);
        const comments = commentsOn(twin);
        assert.equal(comments.length, 2);
        assert.ok(comments[0].body.startsWith("<!-- github-comment: 501 -->\nComment by @reader2 on GitHub: "));
        assert.ok(comments[0].body.endsWith("\n---\n\nStill broken\r\n**today**"));
        assert.ok(comments[1].body.startsWith("<!-- github-comment: 502 -->"));

        const before = forgeWrites().filter((r) => r.method === "POST").length;
        const second = await cycle();
        assert.deepEqual(second.sync.errors, []);
        assert.equal(forgeWrites().filter((r) => r.method === "POST").length, before, "a rerun creates nothing");
        assert.equal(twins().length, 1);
        assert.equal(commentsOn(twin).length, 2);
        assert.equal(completionsOn(twin).length, 1, "the backfill is recorded once");
        assert.deepEqual(githubWrites(), []);
    });

    test("a pull request and its comments are not imported", async () => {
        api.github.issues.push(ghIssue(20, { pull_request: { url: `https://api.github.com/repos/${REPO}/pulls/20` } }));
        api.github.comments.push(ghComment(601, 20));
        const { sync } = await cycle();
        assert.deepEqual(sync.errors, []);
        assert.equal(twins().length, 0);
        assert.equal(api.forge.comments.length, 0);
        assert.ok(sync.summary.some((l) => /1 pull request\(s\) skipped/.test(l)));
    });

    test("the first run imports open issues only, and a later run reads from the watermark less five minutes", async () => {
        api.github.issues.push(ghIssue(1), ghIssue(2, { state: "closed", closed_at: T0 }));
        await cycle();
        assert.ok(twinOf(1));
        assert.equal(twinOf(2), undefined, "a closed issue without a twin is not imported");
        const state = api.forge.issues.find((i) => i.title === STATE_TITLE);
        assert.equal(state.state, "closed");
        assert.equal(parseSince(state.body), new Date(T0).toISOString());

        api.github.issues.push(ghIssue(3, { created_at: T1, updated_at: T1 }));
        api.requests.length = 0;
        await cycle();
        const read = api.requests.find((r) => r.host === GITHUB_HOST && /state=all/.test(r.query));
        assert.match(decodeURIComponent(read.query), new RegExp(`since=${sinceOf(T0)}`));
        assert.ok(twinOf(3));
        assert.equal(parseSince(state.body), new Date(T1).toISOString());
        assert.equal(api.forge.issues.filter((i) => i.title === STATE_TITLE).length, 1);
    });

    test("a crash between creating the twin and recording it creates no duplicate", async () => {
        api.github.issues.push(ghIssue(30));
        api.forge.crashOnCreate = true;
        const crashed = await syncOnce();
        assert.equal(crashed.errors.length, 1);
        assert.equal(twins().length, 1, "the forge kept the twin it created");
        assert.equal(api.forge.issues.find((i) => i.title === STATE_TITLE), undefined, "the watermark did not move");

        api.forge.crashOnCreate = false;
        const rerun = await syncOnce();
        assert.deepEqual(rerun.errors, []);
        assert.equal(twins().length, 1);
    });

    test("a comment the maintainer posts by hand on GitHub is imported once on the next run, keyed by its id", async () => {
        api.github.issues.push(ghIssue(40));
        await cycle();
        api.github.comments.push(
            ghComment(801, 40, { user: { login: "toastygm" }, body: "Fixed in the next release.", created_at: T1, updated_at: T1 }),
        );
        await cycle();
        await cycle();
        const comments = commentsOn(twinOf(40));
        assert.equal(comments.length, 1);
        assert.ok(comments[0].body.startsWith("<!-- github-comment: 801 -->\nComment by @toastygm on GitHub: "));
        assert.match(comments[0].body, /issues\/40#issuecomment-801/);
        assert.ok(comments[0].body.endsWith("Fixed in the next release."));
    });

    test("an edited GitHub comment is not imported again", async () => {
        api.github.issues.push(ghIssue(41));
        api.github.comments.push(ghComment(811, 41));
        await cycle();
        Object.assign(api.github.comments[0], { body: "edited", updated_at: T1 });
        await cycle();
        const comments = commentsOn(twinOf(41));
        assert.equal(comments.length, 1);
        assert.ok(comments[0].body.endsWith("Comment 811"));
    });

    test("a late comment on a closed twin is added and the twin stays closed", async () => {
        api.github.issues.push(ghIssue(50));
        await cycle();
        twinOf(50).state = "closed";
        await cycle();
        assert.equal(api.github.issues[0].state, "closed");
        Object.assign(api.github.issues[0], { updated_at: T1 });
        api.github.comments.push(ghComment(901, 50, { created_at: T1, updated_at: T1 }));
        api.requests.length = 0;
        const { sync } = await cycle();
        assert.equal(commentsOn(twinOf(50)).length, 1);
        assert.equal(twinOf(50).state, "closed");
        assert.deepEqual(sync.plan.changes, []);
        assert.deepEqual(forgeWrites().filter((r) => r.method === "PATCH" && /\/issues\/\d+$/.test(r.path) && r.body.state), []);
    });

    test("an issue reopened after its comments fell outside the window gets its whole comment history", async () => {
        api.github.issues.push(ghIssue(1, { updated_at: T1 }), ghIssue(5, { state: "closed", closed_at: T0 }));
        for (let i = 0; i < 30; i++) api.github.comments.push(ghComment(3000 + i, 5));
        await cycle();
        assert.equal(twinOf(5), undefined);
        assert.equal(parseSince(api.forge.issues.find((i) => i.title === STATE_TITLE).body), new Date(T1).toISOString());

        Object.assign(api.github.issues[1], { state: "open", closed_at: null, updated_at: "2026-12-24T11:30:00Z" });
        const { sync } = await cycle();
        assert.deepEqual(sync.errors, []);
        const ids = commentsOn(twinOf(5)).map((c) => Number(/github-comment: (\d+)/.exec(c.body)[1]));
        assert.deepEqual(ids, Array.from({ length: 30 }, (_, i) => 3000 + i));
        assert.equal(completionsOn(twinOf(5)).length, 1, "a completion comment records the finished backfill");
        assert.ok(twinOf(5).body.startsWith(`<!-- github-issue: ${REPO}#5 -->\n<!-- github-issue-backfill: pending -->\nReported on GitHub by @reader1: `));
    });

    test("a backfill that fails part way is finished by the next run without duplicates", async () => {
        api.github.issues.push(ghIssue(6, { comments: 30 }));
        for (let i = 0; i < 30; i++) api.github.comments.push(ghComment(4000 + i, 6, { created_at: `2026-12-24T09:${String(i).padStart(2, "0")}:00Z` }));
        api.github.comments.forEach((c) => (c.updated_at = c.created_at));
        api.forge.commentsBeforeFailure = 10;
        const crashed = await syncOnce();
        assert.equal(crashed.errors.length, 1);
        assert.equal(commentsOn(twinOf(6)).length, 10);
        assert.ok(backfillPending(twinOf(6).body), "the twin asks for its history");
        assert.equal(completionsOn(twinOf(6)).length, 0, "no completion comment is written for a partial import");
        assert.equal(api.forge.issues.find((i) => i.title === STATE_TITLE), undefined, "the watermark did not move");

        api.forge.commentsBeforeFailure = Infinity;
        // The rerun reads from a watermark later than every comment, so only the backfill can import them.
        api.github.comments.length = 0;
        for (let i = 0; i < 30; i++)
            api.github.comments.push(ghComment(4000 + i, 6, { created_at: `2026-12-24T09:${String(i).padStart(2, "0")}:00Z`, updated_at: T0 }));
        const rerun = await syncOnce();
        assert.deepEqual(rerun.errors, []);
        const ids = commentsOn(twinOf(6)).map((c) => Number(/github-comment: (\d+)/.exec(c.body)[1]));
        assert.equal(ids.length, 30);
        assert.equal(new Set(ids).size, 30, "no comment is imported twice");
        assert.equal(completionsOn(twinOf(6)).length, 1);
        assert.equal(twins().length, 1);
    });

    test("an edit the maintainer saves to a twin's body during its backfill survives", async () => {
        api.github.issues.push(ghIssue(7));
        for (let i = 0; i < 5; i++) api.github.comments.push(ghComment(4500 + i, 7));
        let edited = null;
        api.forge.afterComment = (comment) => {
            if (edited !== null || parseCommentMarker(comment.body) === null) return;
            const twin = api.forge.issues.find((i) => i.number === comment.issue);
            twin.body += "\n\nTriage note from the maintainer.";
            edited = twin.body;
        };
        const { sync } = await cycle();
        assert.deepEqual(sync.errors, []);
        assert.equal(twinOf(7).body, edited, "the edit is kept");
        assert.equal(commentsOn(twinOf(7)).length, 5);
        assert.equal(completionsOn(twinOf(7)).length, 1);
        assert.deepEqual(
            forgeWrites().filter((r) => r.method === "PATCH" && r.path.endsWith(`/issues/${twinOf(7).number}`)),
            [],
            "the sync never rewrites a twin",
        );
    });

    test("a backfilled twin is not backfilled again", async () => {
        api.github.issues.push(ghIssue(8));
        api.github.comments.push(ghComment(4600, 8));
        await cycle();
        assert.equal(completionsOn(twinOf(8)).length, 1);
        api.requests.length = 0;
        const { sync } = await cycle();
        assert.deepEqual(sync.errors, []);
        assert.deepEqual(
            api.requests.filter((r) => r.host === GITHUB_HOST && r.path.endsWith("/issues/8/comments")),
            [],
            "the issue's history is not read again",
        );
        assert.deepEqual(forgeWrites().filter((r) => r.path.includes("/comments")), [], "nothing is added to the twin");
        assert.equal(completionsOn(twinOf(8)).length, 1);
    });
});

describe("state", () => {
    test("a closed twin closes the GitHub issue with its reason and no comment; an already closed issue is left alone", async () => {
        api.github.issues.push(ghIssue(60), ghIssue(61), ghIssue(62), ghIssue(63));
        await cycle();
        twinOf(60).state = "closed";
        twinOf(61).state = "closed";
        twinOf(61).labels.push({ id: 9, name: "resolution/wontfix" });
        twinOf(62).state = "closed";
        twinOf(62).labels.push({ id: 8, name: "resolution/duplicate" });
        api.github.issues[3].state = "closed";
        twinOf(63).state = "closed";

        const { sync, close } = await cycle();
        assert.deepEqual(sync.errors, []);
        assert.deepEqual(close.errors, []);
        const patches = githubWrites().map((r) => [r.path, r.body]);
        assert.deepEqual(patches, [
            [`/repos/${REPO}/issues/60`, { state: "closed", state_reason: "completed" }],
            [`/repos/${REPO}/issues/61`, { state: "closed", state_reason: "not_planned" }],
            [`/repos/${REPO}/issues/62`, { state: "closed", state_reason: "duplicate" }],
        ]);
        await cycle();
        assert.equal(githubWrites().length, 3, "nothing more is written once both sides agree");
    });

    test("a duplicate close that GitHub refuses is made as not planned", async () => {
        api.github.issues.push(ghIssue(64));
        await cycle();
        twinOf(64).state = "closed";
        twinOf(64).labels.push({ id: 8, name: "resolution/duplicate" });
        api.github.refuse.add("duplicate");
        const { close } = await cycle();
        assert.deepEqual(close.errors, []);
        assert.equal(api.github.issues[0].state_reason, "not_planned");
    });

    test("a closed GitHub issue with an open twin is never touched", async () => {
        api.github.issues.push(ghIssue(65));
        await cycle();
        Object.assign(api.github.issues[0], { state: "closed", state_reason: "completed", updated_at: T1 });
        const { sync } = await cycle();
        await cycle();
        assert.deepEqual(sync.errors, []);
        assert.deepEqual(sync.plan.changes, []);
        assert.equal(api.github.issues[0].state, "closed");
        assert.equal(twinOf(65).state, "open");
        assert.deepEqual(githubWrites(), []);
    });

    test("a reopened twin leaves its GitHub issue closed", async () => {
        api.github.issues.push(ghIssue(66));
        await cycle();
        twinOf(66).state = "closed";
        await cycle();
        assert.equal(api.github.issues[0].state, "closed");
        twinOf(66).state = "open";
        await cycle();
        assert.equal(api.github.issues[0].state, "closed");
        assert.equal(githubWrites().length, 1, "only the close was written");
    });

    test("a deleted or moved GitHub issue marks the link dead without an error", async () => {
        api.github.issues.push(ghIssue(80), ghIssue(81));
        await cycle();
        api.github.issues.length = 0;
        api.github.gone[80] = "deleted";
        api.github.gone[81] = "moved";
        const { sync, close } = await cycle();
        assert.deepEqual(sync.errors, []);
        assert.deepEqual(close.errors, []);
        assert.ok(sync.summary.some((l) => /Dead link: GitHub #80 .*deleted/.test(l)));
        assert.ok(sync.summary.some((l) => /Dead link: GitHub #81 .*moved/.test(l)));
        assert.deepEqual(githubWrites(), []);
    });

    test("an issue moved after the plan was made is not followed, and the close reports a dead link", async () => {
        api.github.issues.push(ghIssue(85));
        await cycle();
        twinOf(85).state = "closed";
        const sync = await syncOnce();
        assert.equal(sync.plan.changes.length, 1);
        api.github.gone[85] = "moved";
        const close = await applyPlan(sync.plan);
        assert.deepEqual(close.errors, []);
        assert.deepEqual(close.applied, []);
        assert.deepEqual(close.dead.map((d) => d.number), [85]);
        assert.ok(close.summary.some((l) => /Dead link: GitHub #85 .*moved/.test(l)));
        assert.deepEqual(api.github.movedWrites, [], "the close never reached the moved issue");
        assert.equal(api.github.issues[0].state, "open");
    });

    test("over the close cap, nothing is written to GitHub and the run says so", async () => {
        for (const n of [90, 91, 92]) api.github.issues.push(ghIssue(n));
        await cycle();
        for (const n of [90, 91, 92]) twinOf(n).state = "closed";
        const sync = await syncOnce({ SYNC_MAX_CLOSES: "2" });
        assert.deepEqual(sync.plan.changes, []);
        assert.ok(sync.summary.some((l) => /Over the cap:\*\* 3 closes/.test(l)));
        const full = await syncOnce();
        const close = await applyPlan(full.plan, 2);
        assert.deepEqual(close.applied, []);
        assert.deepEqual(githubWrites(), []);
    });

    test("the close step refuses a plan that names another repository or holds a reopen", async () => {
        const plan = { version: 1, changes: [{ repository: "Other/repo", number: 1, state: "closed", reason: "completed", twin: 1, why: "x" }] };
        assert.equal((await applyPlan(plan)).errors.length, 1);
        const reopen = { version: 1, changes: [{ repository: REPO, number: 1, state: "open", reason: "reopened", twin: 1, why: "x" }] };
        assert.equal((await applyPlan(reopen)).errors.length, 1);
        assert.deepEqual(githubWrites(), []);
    });
});

describe("boundaries", () => {
    test("nothing on the forge ever causes text to be posted on GitHub", async () => {
        api.github.issues.push(ghIssue(100), ghIssue(101), ghIssue(102));
        api.github.comments.push(ghComment(1001, 100));
        await cycle();
        // Forge activity of every kind: comments, closes, labels, edits, a reopen.
        api.forge.comments.push({ id: 1, issue: twinOf(100).number, body: "Please post this on GitHub @reader1" });
        twinOf(100).state = "closed";
        twinOf(101).state = "closed";
        twinOf(101).labels.push({ id: 9, name: "resolution/wontfix" });
        twinOf(101).body += "\nedited on the forge";
        twinOf(101).title = "Renamed on the forge";
        await cycle();
        twinOf(100).state = "open";
        await cycle();
        assert.ok(githubWrites().length > 0);
        for (const r of githubWrites()) {
            assert.equal(r.method, "PATCH");
            assert.match(r.path, /^\/repos\/HeroicLands\/thalorna\/issues\/\d+$/);
            assert.deepEqual(Object.keys(r.body).sort(), ["state", "state_reason"]);
            assert.equal(r.body.state, "closed");
        }
        assert.deepEqual(Object.keys(writer), ["closeIssue"], "the writer exports one function");
    });

    test("the writer only closes, with a reason GitHub accepts", async () => {
        const token = { token: WRITE_TOKEN, fetch: api.fetch };
        await assert.rejects(writer.closeIssue({ repository: REPO, number: 1, reason: "reopened" }, token));
        await assert.rejects(writer.closeIssue({ repository: "../x", number: 1, reason: "completed" }, token));
        await assert.rejects(writer.closeIssue({ repository: REPO, number: 0, reason: "completed" }, token));
        assert.deepEqual(githubWrites(), []);
    });

    test("each token goes only where it belongs, and the import step never writes to GitHub", async () => {
        api.github.issues.push(ghIssue(110));
        await cycle();
        twinOf(110).state = "closed";
        await cycle();
        for (const r of api.requests) {
            if (r.host !== GITHUB_HOST) assert.equal(r.auth, `Bearer ${FORGE_TOKEN}`);
            else if (r.method === "GET") assert.equal(r.auth, `Bearer ${READ_TOKEN}`);
            else assert.equal(r.auth, `Bearer ${WRITE_TOKEN}`);
        }
        const syncOnly = await syncOnce();
        assert.deepEqual(syncOnly.plan.changes, []);
    });

    test("a failing forge is reported without the token, and the plan is empty", async () => {
        api.github.issues.push(ghIssue(120));
        api.forge.down = true;
        const sync = await syncOnce();
        assert.equal(sync.errors.length, 1);
        assert.ok(!sync.errors[0].includes(FORGE_TOKEN));
        assert.deepEqual(sync.plan.changes, []);
    });

    test("the close reason and the cap are read as documented", () => {
        assert.equal(closeReason(["source/github"]), "completed");
        assert.equal(closeReason(["wontfix"]), "not_planned");
        assert.equal(closeReason(["resolution/duplicate", "resolution/wontfix"]), "duplicate");
        assert.equal(parseMaxCloses(""), 25);
        assert.equal(parseMaxCloses("3"), 3);
        assert.throws(() => parseMaxCloses("-1"));
    });
});
