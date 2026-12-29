/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { ApiError } from "../lib/forge.mjs";
import {
    annotation,
    closedIssues,
    commitsOf,
    compareVersionTags,
    forgeApi,
    main,
    parseLog,
    parseVersionTag,
    previousTag,
    pullRequestMismatch,
    pullRequestOf,
    pullRequestsIn,
    stampRelease,
    StampError,
    summaryOf,
    versionTagsOldestFirst,
} from "./stamp-release-milestone.mjs";

describe("version tags", () => {
    test("a version tag is v and X.Y.Z with an optional prerelease", () => {
        assert.deepEqual(parseVersionTag("v1.2.3"), { core: [1, 2, 3], pre: [] });
        assert.deepEqual(parseVersionTag("v0.9.0-beta.2"), { core: [0, 9, 0], pre: ["beta", "2"] });
        for (const name of ["1.2.3", "v1.2", "v01.2.3", "v1.2.3+build", "release-1", "v1.2.3-"]) {
            assert.equal(parseVersionTag(name), null, name);
        }
    });

    test("tags sort by semantic-version precedence, not as text", () => {
        assert.deepEqual(versionTagsOldestFirst(["v0.10.0", "v0.9.1", "v0.9.0", "v1.0.0-rc.1", "v1.0.0", "v0.9.10", "latest", "v0.9.2"]), [
            "v0.9.0",
            "v0.9.1",
            "v0.9.2",
            "v0.9.10",
            "v0.10.0",
            "v1.0.0-rc.1",
            "v1.0.0",
        ]);
    });

    test("prerelease identifiers compare numerically, numbers before words, shorter first", () => {
        const ordered = ["v1.0.0-alpha", "v1.0.0-alpha.1", "v1.0.0-alpha.beta", "v1.0.0-beta", "v1.0.0-beta.2", "v1.0.0-beta.11", "v1.0.0-rc.1", "v1.0.0"];
        for (let i = 1; i < ordered.length; i++) {
            assert.ok(compareVersionTags(ordered[i - 1], ordered[i]) < 0, `${ordered[i - 1]} < ${ordered[i]}`);
            assert.ok(compareVersionTags(ordered[i], ordered[i - 1]) > 0, `${ordered[i]} > ${ordered[i - 1]}`);
        }
        assert.equal(compareVersionTags("v2.0.0", "v2.0.0"), 0);
    });

    test("the previous tag is the highest version tag below the release", () => {
        const tags = ["v0.1.0", "v0.2.0", "v0.10.0", "v0.3.0", "nightly", "v1.0.0"];
        assert.equal(previousTag(tags, "v0.10.0"), "v0.3.0");
        assert.equal(previousTag(tags, "v1.0.0"), "v0.10.0");
        assert.equal(previousTag(tags, "v0.2.0"), "v0.1.0");
    });

    test("the first release has no previous tag, so its range starts at the root", () => {
        assert.equal(previousTag([], "v0.1.0"), null);
        assert.equal(previousTag(["v0.1.0"], "v0.1.0"), null);
        assert.equal(previousTag(["v0.2.0", "notes"], "v0.1.0"), null);
    });

    test("a release that is not a version tag is refused", () => {
        assert.throws(() => previousTag(["v0.1.0"], "release-2"), StampError);
    });
});

describe("commit subjects", () => {
    test("a squash-merge subject names its pull request in its final (#N)", () => {
        assert.equal(pullRequestOf("Retry temporary forge merge readiness failures (#95)"), 95);
        assert.equal(pullRequestOf("Version packages pull requests are assigned to toastygm (#96) (#97)"), 97);
        assert.equal(pullRequestOf("chore(deps): Update patch dependencies (#99)"), 99);
        assert.equal(pullRequestOf("Fix the parser (#12) "), 12);
    });

    test("a subject without a final (#N) names no pull request", () => {
        assert.equal(pullRequestOf("Start"), null);
        assert.equal(pullRequestOf("Fix (#12) in the middle"), null);
        assert.equal(pullRequestOf("Fix the parser #12"), null);
        assert.equal(pullRequestOf("Fix the parser (#0)"), null);
    });

    test("a Version Packages commit is never a pull request to stamp", () => {
        assert.equal(pullRequestOf("chore(release): version packages (#101)"), null);
        assert.equal(pullRequestOf("chore(release): Version Packages (#101)"), null);
    });

    test("git log output splits into commits, keeping separators in a subject", () => {
        const sep = "\x1f";
        assert.deepEqual(parseLog(`aaa${sep}One (#1)\nbbb${sep}Two${sep}more (#2)\n`), [
            { sha: "aaa", subject: "One (#1)" },
            { sha: "bbb", subject: `Two${sep}more (#2)` },
        ]);
        assert.deepEqual(parseLog(""), []);
    });

    test("a release's commits sort into the pull requests they name, oldest first, and the commits it skips", () => {
        const { pulls, skipped } = pullRequestsIn([
            { sha: "c4", subject: "chore(release): version packages (#14)" },
            { sha: "c3", subject: "Add a feature (#13)" },
            { sha: "c2", subject: "Direct push to main" },
            { sha: "c1", subject: "Fix a bug (#11)" },
            { sha: "c0", subject: "Revert a fix (#11)" },
        ]);
        assert.deepEqual(
            pulls.map((pull) => [pull.number, pull.sha]),
            [
                [11, "c0"],
                [11, "c1"],
                [13, "c3"],
            ],
            "two commits naming one number are both candidates until the forge confirms one",
        );
        assert.deepEqual(
            skipped.map(({ sha, reason }) => [sha, reason]),
            [
                ["c2", "its subject names no pull request"],
                ["c4", "a Version Packages commit"],
            ],
        );
    });
});

describe("matching a subject's number to the forge", () => {
    const sha = "4f383488c8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    test("a pull request merged as the commit matches, in any letter case", () => {
        assert.equal(pullRequestMismatch({ merged: true, merge_commit_sha: sha }, sha), null);
        assert.equal(pullRequestMismatch({ merged: true, merge_commit_sha: sha.toUpperCase() }, sha), null);
    });

    test("a pull request merged as another commit does not match, and the reason names both", () => {
        const reason = pullRequestMismatch({ merged: true, merge_commit_sha: "9874306fddbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }, sha);
        assert.match(reason, /9874306fdd/);
        assert.match(reason, /4f383488c8/);
    });

    test("an unmerged pull request, or one with no merge commit, does not match", () => {
        assert.match(pullRequestMismatch({ merged: false, merge_commit_sha: sha }, sha), /not merged/);
        assert.match(pullRequestMismatch({ merged: true, merge_commit_sha: null }, sha), /no merge commit/);
        assert.match(pullRequestMismatch({}, sha), /not merged/);
    });
});

describe("pull request bodies", () => {
    test("only lines reading exactly Closes #N close an issue", () => {
        const body = [
            "Adds the thing.",
            "",
            "Closes #12",
            "Refs #3",
            "Closes #12",
            "  Closes #14  ",
            "Closes #15\r",
            "Closes #16 and #17",
            "closes #18",
            "Fixes #19",
            "Closes HeroicLands/other#20",
            "This Closes #21",
            "- Closes #22",
            "Closes  #23",
        ].join("\n");
        assert.deepEqual(closedIssues(body), [12, 14, 15]);
    });

    test("an empty or missing body closes nothing", () => {
        assert.deepEqual(closedIssues(""), []);
        assert.deepEqual(closedIssues(null), []);
        assert.deepEqual(closedIssues(undefined), []);
    });
});

/**
 * An in-memory forge: issues and pull requests by number, milestones by id,
 * and a record of every write. A pull request carries `merged` and
 * `merge_commit_sha`, and reading an issue as a pull request answers 404, as
 * Gitea does. `failReads` maps a number to the status its reads answer;
 * `dropMilestone` accepts a milestone change and leaves the item without one.
 */
function fakeForge({ items, milestones = [], refuseClosedMilestone = false, refuse = null, failReads = {}, dropMilestone = false }) {
    const state = {
        items: structuredClone(items),
        milestones: structuredClone(milestones),
        writes: [],
    };
    let nextId = 100;
    const write = (entry) => {
        if (refuse) throw new ApiError(entry[0], "/x", refuse, "refused");
        state.writes.push(entry);
    };
    const reads = [];
    const api = {
        milestoneKey: (m) => (Number.isInteger(m?.id) && m.id > 0 ? m.id : null),
        async getIssue(number) {
            reads.push(["issue", number]);
            if (failReads[number]) throw new ApiError("GET", `/issues/${number}`, failReads[number], "failed");
            const item = state.items[number];
            if (!item) throw new ApiError("GET", `/issues/${number}`, 404, "not found");
            return structuredClone(item);
        },
        async getPull(number) {
            reads.push(["pull", number]);
            if (failReads[number]) throw new ApiError("GET", `/pulls/${number}`, failReads[number], "failed");
            const item = state.items[number];
            if (!item?.pull_request) throw new ApiError("GET", `/pulls/${number}`, 404, "not found");
            const { merged, merge_commit_sha } = item.pull_request;
            return structuredClone({ number, merged, merge_commit_sha, state: item.state, body: item.body, milestone: item.milestone });
        },
        async listMilestones() {
            return structuredClone(state.milestones);
        },
        async createMilestone(title) {
            write(["create", title]);
            state.milestones.push({ id: nextId++, title, state: "open" });
        },
        async setMilestoneState(id, value) {
            write(["state", id, value]);
            state.milestones.find((m) => m.id === id).state = value;
        },
        async setIssueMilestone(number, id) {
            const milestone = state.milestones.find((m) => m.id === id);
            if (refuseClosedMilestone && milestone.state === "closed") throw new ApiError("PATCH", "/x", 422, "closed");
            write(["stamp", number, id]);
            if (!dropMilestone) state.items[number].milestone = structuredClone(milestone);
            return structuredClone(state.items[number]);
        },
    };
    return { api, state, reads };
}

/** A pull request merged as the commit `sha`. */
const pr = (sha, body, milestone = null) => ({ pull_request: { merged: true, merge_commit_sha: sha }, state: "closed", body, milestone });
/** The commit that names pull request `number`, as `pullRequestsIn` gives it. */
const commit = (number, sha = `s${number}`) => ({ number, sha, subject: `Change (#${number})` });
const issue = (state, milestone = null) => ({ pull_request: null, state, body: "", milestone });
const quiet = () => {};

describe("stamping a release", () => {
    const items = {
        1: issue("closed"),
        2: issue("open"),
        3: issue("closed"),
        4: issue("closed", { id: 7, title: "v0.1.0" }),
        5: pr("s5", "Closes #1\nCloses #2\nRefs #3\nCloses #4"),
        6: pr("s6", "Closes #1\nCloses #8"),
        9: pr("s9", "", { id: 7, title: "v0.1.0" }),
        10: issue("closed"),
    };
    const pulls = [5, 6, 9, 10, 11].map((number) => commit(number));

    test("it creates the milestone, stamps unstamped items, keeps stamped ones and closes it", async () => {
        const { api, state } = fakeForge({ items, milestones: [{ id: 7, title: "v0.1.0", state: "closed" }] });
        const result = await stampRelease({ api, tag: "v0.2.0", pulls, dryRun: false, log: quiet });
        assert.deepEqual(result.stamped, ["pull request #5", "issue #1", "pull request #6"]);
        assert.deepEqual(result.kept, ["issue #4 (keeps v0.1.0)", "pull request #9 (keeps v0.1.0)"]);
        assert.deepEqual(
            result.skipped.map((s) => [s.what, s.warning ?? false]),
            [
                ["issue #2", false],
                ["issue #8", false],
            ],
        );
        assert.deepEqual(
            result.unmatched.map((u) => u.what),
            ["#10", "#11"],
            "an issue's number, or a number with no pull request, is not a pull request in the release",
        );
        assert.equal(state.items[3].milestone, null, "an issue only referenced is not stamped");
        assert.equal(state.items[2].milestone, null, "an open issue is not stamped");
        assert.equal(state.items[4].milestone.title, "v0.1.0", "an existing milestone is never overwritten");
        const created = state.milestones.find((m) => m.title === "v0.2.0");
        assert.equal(created.state, "closed");
        assert.deepEqual(state.writes[0], ["create", "v0.2.0"]);
        assert.deepEqual(state.writes.at(-1), ["state", created.id, "closed"]);
        assert.equal(result.wrote, true);
    });

    test("a second run on the same tag writes nothing", async () => {
        const { api, state } = fakeForge({ items });
        await stampRelease({ api, tag: "v0.2.0", pulls, dryRun: false, log: quiet });
        const before = state.writes.length;
        const again = await stampRelease({ api, tag: "v0.2.0", pulls, dryRun: false, log: quiet });
        assert.equal(state.writes.length, before);
        assert.equal(again.wrote, false);
        assert.deepEqual(again.stamped, []);
        assert.ok(again.kept.includes("pull request #5 (already in v0.2.0)"));
    });

    test("a dry run reports what it would stamp and writes nothing", async () => {
        const { api, state } = fakeForge({ items });
        const lines = [];
        const result = await stampRelease({ api, tag: "v0.2.0", pulls, dryRun: true, log: (line) => lines.push(line) });
        assert.deepEqual(state.writes, []);
        assert.equal(result.wrote, false);
        assert.deepEqual(result.stamped, ["pull request #5", "issue #1", "pull request #6"]);
        assert.ok(lines.some((line) => /would create the milestone v0\.2\.0/.test(line)));
        assert.match(summaryOf(result)[0], /would stamp 3/);
    });

    test("a dry run's forge operations refuse to write", async () => {
        const api = forgeApi({ GITHUB_API_URL: "http://forge.invalid/api/v1" }, "o/r", "t", { dryRun: true });
        await assert.rejects(api.createMilestone("v1.0.0"), /writes nothing/);
        await assert.rejects(api.setMilestoneState(1, "closed"), /writes nothing/);
        await assert.rejects(api.setIssueMilestone(1, 1), /writes nothing/);
    });

    test("a closed milestone is reopened while new items are added, then closed again", async () => {
        const { api, state } = fakeForge({
            items: { 5: pr("s5", "Closes #1"), 1: issue("closed") },
            milestones: [{ id: 3, title: "v0.2.0", state: "closed" }],
            refuseClosedMilestone: true,
        });
        const result = await stampRelease({ api, tag: "v0.2.0", pulls: [commit(5)], dryRun: false, log: quiet });
        assert.deepEqual(result.failed, []);
        assert.deepEqual(state.writes, [
            ["state", 3, "open"],
            ["stamp", 5, 3],
            ["stamp", 1, 3],
            ["state", 3, "closed"],
        ]);
    });

    test("a release with no pull requests still gets its milestone, created and closed", async () => {
        const { api, state } = fakeForge({ items: {} });
        await stampRelease({ api, tag: "v0.1.0", pulls: [], dryRun: false, log: quiet });
        assert.deepEqual(state.milestones.map((m) => [m.title, m.state]), [["v0.1.0", "closed"]]);
    });

    test("a token the forge refuses stops the stamping with its status", async () => {
        const { api } = fakeForge({ items: { 5: pr("s5", "") }, refuse: 403 });
        await assert.rejects(
            stampRelease({ api, tag: "v0.2.0", pulls: [commit(5)], dryRun: false, log: quiet }),
            (e) => e instanceof ApiError && e.status === 403,
        );
    });

    test("a number from imported history names a pull request merged as another commit, and nothing is stamped for it", async () => {
        const { api, state, reads } = fakeForge({
            items: { 54: pr("9874306fdd", "Closes #60"), 60: issue("closed") },
        });
        const result = await stampRelease({ api, tag: "v0.8.0", pulls: [commit(54, "4f383488c8")], dryRun: false, log: quiet });
        assert.deepEqual(result.stamped, []);
        assert.equal(state.items[54].milestone, null);
        assert.equal(state.items[60].milestone, null, "the issues its body closes are not stamped either");
        assert.ok(!reads.some(([kind, n]) => kind === "issue" && n === 60), "its body is not followed");
        assert.equal(result.unmatched.length, 1);
        assert.equal(result.unmatched[0].what, "#54");
        assert.match(result.unmatched[0].reason, /9874306fdd.*4f383488c8/);
        const lines = summaryOf(result);
        assert.match(lines[0], /unmatched 1/);
        const heading = lines.indexOf("  not stamped: number does not match a merged pull request");
        assert.ok(heading > 0);
        assert.match(lines[heading + 1], /^ {4}#54 from 4f38348 "Change \(#54\)": /);
    });

    test("an unmerged pull request is not stamped", async () => {
        const { api, state } = fakeForge({ items: { 5: { ...pr("s5", ""), pull_request: { merged: false, merge_commit_sha: null } } } });
        const result = await stampRelease({ api, tag: "v0.2.0", pulls: [commit(5)], dryRun: false, log: quiet });
        assert.deepEqual(result.stamped, []);
        assert.equal(state.items[5].milestone, null);
        assert.match(result.unmatched[0].reason, /not merged/);
    });

    test("of two commits naming one number, the pull request's merge commit is stamped and the other is unmatched", async () => {
        const { api, reads } = fakeForge({ items: { 54: pr("gitea54", "") } });
        const result = await stampRelease({
            api,
            tag: "v1.0.0",
            pulls: [commit(54, "github54"), commit(54, "gitea54")],
            dryRun: false,
            log: quiet,
        });
        assert.deepEqual(result.stamped, ["pull request #54"]);
        assert.deepEqual(
            result.unmatched.map((u) => u.sha),
            ["github54"],
        );
        assert.equal(reads.filter(([kind]) => kind === "pull").length, 1, "each pull request is read once");
    });

    test("an item that cannot be read is skipped, with a warning unless the forge says it does not exist", async () => {
        const { api } = fakeForge({ items: { 5: pr("s5", "Closes #1\nCloses #2"), 1: issue("closed") }, failReads: { 1: 500, 7: 502 } });
        const result = await stampRelease({ api, tag: "v0.2.0", pulls: [commit(5), commit(7)], dryRun: true, log: quiet });
        assert.deepEqual(
            result.skipped.map((s) => [s.what, s.warning]),
            [
                ["issue #1", true],
                ["issue #2", false],
                ["pull request #7", true],
            ],
        );
    });

    test("a milestone with no handle the forge accepts stops the stamping before any item is written", async () => {
        const { api, state } = fakeForge({
            items: { 5: pr("s5", "") },
            milestones: [{ title: "v0.2.0", state: "open" }],
        });
        await assert.rejects(stampRelease({ api, tag: "v0.2.0", pulls: [commit(5)], dryRun: false, log: quiet }), StampError);
        assert.deepEqual(state.writes, []);
        assert.equal(state.items[5].milestone, null);
    });

    test("a write the forge accepts without showing the milestone is a failure, not a stamp", async () => {
        const { api } = fakeForge({ items: { 5: pr("s5", "") }, dropMilestone: true });
        const result = await stampRelease({ api, tag: "v0.2.0", pulls: [commit(5)], dryRun: false, log: quiet });
        assert.deepEqual(result.stamped, []);
        assert.deepEqual(
            result.failed.map((f) => f.what),
            ["pull request #5"],
        );
    });
});

describe("the forge's milestone handle", () => {
    test("Gitea's is the milestone id and GitHub's the number", () => {
        const gitea = forgeApi({ GITHUB_API_URL: "http://forge.invalid/api/v1", GITHUB_SERVER_URL: "http://forge.invalid" }, "o/r", "t", { dryRun: true });
        assert.equal(gitea.milestoneKey({ id: 12, number: 3 }), 12);
        const github = forgeApi({ GITHUB_API_URL: "https://api.github.com", GITHUB_SERVER_URL: "https://github.com" }, "o/r", "t", { dryRun: true });
        assert.equal(github.milestoneKey({ id: 12, number: 3 }), 3);
    });

    test("a milestone without that field has no handle", () => {
        const gitea = forgeApi({ GITHUB_API_URL: "http://forge.invalid/api/v1", GITHUB_SERVER_URL: "http://forge.invalid" }, "o/r", "t", { dryRun: true });
        assert.equal(gitea.milestoneKey({ number: 3 }), null);
        assert.equal(gitea.milestoneKey({ id: 0 }), null);
        assert.equal(gitea.milestoneKey(null), null);
        const github = forgeApi({ GITHUB_API_URL: "https://api.github.com", GITHUB_SERVER_URL: "https://github.com" }, "o/r", "t", { dryRun: true });
        assert.equal(github.milestoneKey({ id: 12 }), null);
    });
});

describe("warnings", () => {
    test("a warning is one workflow command, with line breaks and percent signs escaped", () => {
        assert.equal(annotation("50% done\r\nnext line"), "::warning title=stamp-release-milestone::50%25 done%0D%0Anext line");
    });

    test("without GITHUB_SERVER_URL the script warns, exits normally and stamps nothing", async (t) => {
        const printed = [];
        t.mock.method(console, "log", (line) => printed.push(line));
        await main({ GITHUB_API_URL: "http://forge.invalid/api/v1", STAMP_REPOSITORY: "o/r", STAMP_TOKEN: "t", STAMP_TAG: "v1.0.0" }, "/nonexistent");
        assert.equal(printed.length, 1);
        assert.match(printed[0], /^::warning title=stamp-release-milestone::GITHUB_SERVER_URL is not set/);
    });
});

describe("a release's commits in a repository", () => {
    const scratch = [];
    after(() => scratch.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

    const isolated = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    for (const key of Object.keys(isolated)) if (/^(GIT_(AUTHOR|COMMITTER)_|GITHUB_)/.test(key)) delete isolated[key];
    const who = ["-c", "user.name=Owner", "-c", "user.email=owner@example.invalid"];
    const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: isolated, encoding: "utf8" }).trim();

    /**
     * main: two pull requests, the first release, a merged side branch whose
     * own commits are not on the first-parent history, and the second release.
     */
    function repository() {
        const work = mkdtempSync(join(tmpdir(), "stamp-release-"));
        scratch.push(work);
        git(work, "init", "-q", "-b", "main");
        // One file per commit, so the side branch merges without a conflict.
        const commit = (subject) => {
            writeFileSync(join(work, subject.replace(/[^A-Za-z0-9]+/g, "-")), `${subject}\n`);
            git(work, "add", "-A");
            git(work, ...who, "commit", "-q", "-m", subject);
        };
        commit("Start");
        commit("First change (#1)");
        commit("chore(release): version packages (#2)");
        git(work, "tag", "v0.1.0");
        git(work, "switch", "-q", "-c", "side");
        commit("Side work (#7)");
        git(work, "switch", "-q", "main");
        commit("Second change (#3)");
        git(work, ...who, "merge", "-q", "--no-ff", "-m", "Merge the side branch (#8)", "side");
        commit("chore(release): version packages (#4)");
        git(work, "tag", "v0.2.0");
        return work;
    }

    test("the first release's range starts at the root", () => {
        const work = repository();
        const { pulls, skipped } = pullRequestsIn(commitsOf(work, "v0.1.0", null));
        assert.deepEqual(
            pulls.map((p) => p.number),
            [1],
        );
        assert.deepEqual(
            skipped.map((s) => s.subject),
            ["Start", "chore(release): version packages (#2)"],
        );
    });

    test("a later release's range follows the first parent from the previous tag", () => {
        const work = repository();
        const { pulls } = pullRequestsIn(commitsOf(work, "v0.2.0", "v0.1.0"));
        assert.deepEqual(
            pulls.map((p) => p.number),
            [3, 8],
        );
    });
});
