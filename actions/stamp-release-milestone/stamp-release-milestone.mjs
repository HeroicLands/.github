/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Stamp a release's pull requests, and the issues they close, with a milestone
 * named after the release tag.
 *
 * The pull requests in a release are the squash-merge commits on the
 * first-parent history between the previous version tag and the new one whose
 * subject ends in `(#N)`. A Version Packages commit is not one. The number is
 * only a candidate: it counts when the forge reports pull request N merged with
 * that very commit as its merge commit. A number that does not match, such as
 * one carried over from another forge in imported history, is listed as not
 * stamped and nothing it names is touched.
 *
 * The issues a pull request delivers are the lines of its body that read
 * exactly `Closes #N`, the organization's closing rule; an issue only
 * mentioned, with `Refs #N` or in prose, is not stamped.
 *
 * The milestone is created when missing, set on every pull request and closed
 * issue that has no milestone, and closed. An existing milestone is never
 * overwritten, so a second run changes nothing and a backfill gives each item
 * the oldest release that contains it.
 *
 * Stamping never fails a release: every error is reported as a warning and the
 * script exits 0. A dry run reads the forge and writes nothing. When the forge
 * cannot be told apart, or a milestone has no handle the forge accepts, the
 * script warns and writes nothing.
 *
 * The environment:
 *
 * | Variable | |
 * | --- | --- |
 * | `STAMP_TOKEN` | a forge token that can write issues and pull requests |
 * | `STAMP_TAG` | the release tag; ignored in a backfill |
 * | `STAMP_REPOSITORY` | `owner/repo`; empty means `GITHUB_REPOSITORY` |
 * | `STAMP_DRY_RUN` | `true` reads and reports, and writes nothing |
 * | `STAMP_BACKFILL` | `true` stamps every version tag, oldest first |
 * | `GITHUB_API_URL` | the forge's API base, which the runner sets |
 * | `GITHUB_SERVER_URL` | the forge's web address, which the runner sets; it tells GitHub from Gitea |
 * @module
 */

import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { isEntryPoint } from "../lib/entry.mjs";
import { ApiError, forgeOf, readAll, readOne, send } from "../lib/forge.mjs";

/** The prefix every line this script prints carries. */
const NAME = "stamp-release-milestone";

/** A version tag: `v` and an `X.Y.Z` version with an optional prerelease. */
const VERSION_TAG = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** The subject of a Version Packages commit, which is never stamped. */
const RELEASE_COMMIT = /^chore\(release\): version packages\b/i;

/** The pull request a squash-merge subject names, as its final `(#N)`. */
const PULL_REQUEST_SUFFIX = /\(#([1-9][0-9]*)\)\s*$/;

/** A body line that closes an issue: exactly `Closes #N`, and nothing else. */
const CLOSES_LINE = /^Closes #([1-9][0-9]*)$/;

/** A failure that ends the stamping of one release with a warning. */
export class StampError extends Error {}

/**
 * The parts of a version tag, or `null` when the name is not one.
 *
 * @param {string} tag
 * @returns {{core: number[], pre: string[]} | null}
 */
export function parseVersionTag(tag) {
    const match = VERSION_TAG.exec(tag);
    if (!match) return null;
    return {
        core: [Number(match[1]), Number(match[2]), Number(match[3])],
        pre: match[4] ? match[4].split(".") : [],
    };
}

/** Semantic-version precedence of two prerelease identifiers. */
function compareIdentifiers(a, b) {
    const numericA = /^[0-9]+$/.test(a);
    const numericB = /^[0-9]+$/.test(b);
    if (numericA && numericB) return Math.sign(Number(a) - Number(b));
    if (numericA !== numericB) return numericA ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Semantic-version precedence of two version tags: negative when `a` is the
 * older, positive when it is the newer, zero when they are equal. A version
 * with a prerelease precedes the same version without one.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 * @throws {StampError} when either is not a version tag
 */
export function compareVersionTags(a, b) {
    const left = parseVersionTag(a);
    const right = parseVersionTag(b);
    if (!left || !right) throw new StampError(`${left ? b : a} is not a version tag`);
    for (let i = 0; i < 3; i++) {
        if (left.core[i] !== right.core[i]) return Math.sign(left.core[i] - right.core[i]);
    }
    if (!left.pre.length || !right.pre.length) return Math.sign(right.pre.length - left.pre.length);
    for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
        const order = compareIdentifiers(left.pre[i], right.pre[i]);
        if (order) return order;
    }
    return Math.sign(left.pre.length - right.pre.length);
}

/**
 * The version tags among `tags`, oldest first. Other names are left out.
 *
 * @param {readonly string[]} tags
 * @returns {string[]}
 */
export function versionTagsOldestFirst(tags) {
    return [...new Set(tags)].filter((tag) => parseVersionTag(tag)).sort(compareVersionTags);
}

/**
 * The highest version tag below `tag`, or `null` for the first release, whose
 * range starts at the root.
 *
 * @param {readonly string[]} tags every tag in the repository
 * @param {string} tag the release
 * @returns {string | null}
 * @throws {StampError} when `tag` is not a version tag
 */
export function previousTag(tags, tag) {
    if (!parseVersionTag(tag)) throw new StampError(`${tag} is not a version tag (v<X.Y.Z>)`);
    const below = versionTagsOldestFirst(tags).filter((other) => compareVersionTags(other, tag) < 0);
    return below.at(-1) ?? null;
}

/**
 * The pull request a commit subject names, or `null` when it names none or is
 * a Version Packages commit.
 *
 * @param {string} subject
 * @returns {number | null}
 */
export function pullRequestOf(subject) {
    if (RELEASE_COMMIT.test(subject)) return null;
    const match = PULL_REQUEST_SUFFIX.exec(subject);
    return match ? Number(match[1]) : null;
}

/**
 * The issues a pull request body closes, in order and without repeats: the
 * lines that read exactly `Closes #N`. Surrounding whitespace and a carriage
 * return are allowed; any other text on the line, another keyword or another
 * repository's issue is not a closing line.
 *
 * @param {string | null | undefined} body
 * @returns {number[]}
 */
export function closedIssues(body) {
    const found = [];
    for (const line of String(body ?? "").split("\n")) {
        const match = CLOSES_LINE.exec(line.trim());
        if (match && !found.includes(Number(match[1]))) found.push(Number(match[1]));
    }
    return found;
}

/**
 * The commits of `git log --format=%H%x1f%s` output.
 *
 * @param {string} output
 * @returns {{sha: string, subject: string}[]}
 */
export function parseLog(output) {
    return output
        .split("\n")
        .filter(Boolean)
        .map((line) => {
            const [sha, ...rest] = line.split("\x1f");
            return { sha, subject: rest.join("\x1f") };
        });
}

/**
 * Why a pull request the forge reports is not the one a squash commit names,
 * or `null` when it is: it must be merged, with the commit as its merge commit.
 *
 * @param {{merged?: boolean, merge_commit_sha?: string | null}} pull the forge's pull request
 * @param {string} sha the commit whose subject names it
 * @returns {string | null}
 */
export function pullRequestMismatch(pull, sha) {
    const commit = String(sha).toLowerCase();
    if (pull?.merged !== true) return `it is not merged, so it is not commit ${commit.slice(0, 10)}`;
    const merged = String(pull.merge_commit_sha ?? "").toLowerCase();
    if (!merged) return `the forge records no merge commit for it, so it is not commit ${commit.slice(0, 10)}`;
    if (merged !== commit) return `it was merged as ${merged.slice(0, 10)}, not as commit ${commit.slice(0, 10)}`;
    return null;
}

/**
 * Sort a release's commits into the pull requests it names and the commits
 * it skips, with the reason for each. A named pull request is a candidate
 * until the forge confirms it (see `pullRequestMismatch`), so two commits
 * naming the same number are both kept: at most one of them is its merge
 * commit.
 *
 * @param {{sha: string, subject: string}[]} commits newest first
 * @returns {{pulls: {number: number, sha: string, subject: string}[], skipped: {sha: string, subject: string, reason: string}[]}}
 */
export function pullRequestsIn(commits) {
    const pulls = [];
    const skipped = [];
    for (const commit of [...commits].reverse()) {
        if (RELEASE_COMMIT.test(commit.subject)) {
            skipped.push({ ...commit, reason: "a Version Packages commit" });
            continue;
        }
        const number = pullRequestOf(commit.subject);
        if (number === null) skipped.push({ ...commit, reason: "its subject names no pull request" });
        else pulls.push({ number, ...commit });
    }
    return { pulls, skipped };
}

/** Run git in `cwd`; a non-zero exit not in `allow` throws a stamping error. */
function git(cwd, args, { allow = [] } = {}) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.error) throw new StampError(`could not run git: ${result.error.message}`);
    if (result.status !== 0 && !allow.includes(result.status)) {
        throw new StampError(`\`git ${args.join(" ")}\` exited ${result.status}: ${(result.stderr || result.stdout).trim()}`);
    }
    return { status: result.status, stdout: result.stdout.trim() };
}

/** Every tag in the checkout. */
export function tagsIn(cwd) {
    return git(cwd, ["tag", "--list"]).stdout.split("\n").filter(Boolean);
}

/**
 * Make sure the checkout has `tag`, fetching it from `origin` when it does
 * not: a tag pushed straight from a commit exists only on the remote.
 *
 * @throws {StampError} when neither the checkout nor the remote has it
 */
export function ensureTag(cwd, tag) {
    const has = () => git(cwd, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], { allow: [1, 128] }).status === 0;
    if (has()) return;
    git(cwd, ["fetch", "--quiet", "--no-tags", "origin", `+refs/tags/${tag}:refs/tags/${tag}`], { allow: [1, 128] });
    if (!has()) throw new StampError(`the tag ${tag} is in neither the checkout nor its remote; nothing to stamp`);
}

/**
 * The commits of a release, newest first: the first-parent history from the
 * tag back to the previous tag, or to the root for the first release.
 *
 * @param {string} cwd
 * @param {string} tag
 * @param {string | null} prev
 */
export function commitsOf(cwd, tag, prev) {
    const range = prev ? `refs/tags/${prev}..refs/tags/${tag}` : `refs/tags/${tag}`;
    // A full history is needed; a shallow checkout ends the walk early.
    if (git(cwd, ["rev-parse", "--is-shallow-repository"]).stdout === "true") {
        throw new StampError("the checkout is shallow; check out with `fetch-depth: 0`");
    }
    return parseLog(git(cwd, ["log", "--first-parent", "--format=%H%x1f%s", range]).stdout);
}

/**
 * The forge operations stamping uses, on `repo` with `token`. In a dry run the
 * writing operations refuse, so no path through the script can write.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} repo `owner/repo`
 * @param {string | undefined} token
 * @param {{dryRun: boolean}} options
 */
export function forgeApi(env, repo, token, { dryRun }) {
    const forge = forgeOf(env);
    const base = `/repos/${repo}`;
    const refuse = async () => {
        throw new StampError("a dry run writes nothing");
    };
    return {
        /**
         * A milestone's handle in issue and milestone requests, GitHub's
         * number or Gitea's id, or `null` when it carries no positive integer
         * there.
         */
        milestoneKey: (milestone) => {
            const key = forge.github ? milestone?.number : milestone?.id;
            return Number.isInteger(key) && key > 0 ? key : null;
        },
        getIssue: (number) => readOne(forge, `${base}/issues/${number}`, token),
        getPull: (number) => readOne(forge, `${base}/pulls/${number}`, token),
        listMilestones: () => readAll(forge, `${base}/milestones?state=all`, token),
        createMilestone: dryRun
            ? refuse
            : (title) =>
                  send(forge, "POST", `${base}/milestones`, token, {
                      title,
                      description: `The pull requests and issues released in ${title}.`,
                  }),
        setMilestoneState: dryRun ? refuse : (key, state) => send(forge, "PATCH", `${base}/milestones/${key}`, token, { state }),
        setIssueMilestone: dryRun ? refuse : (number, key) => send(forge, "PATCH", `${base}/issues/${number}`, token, { milestone: key }),
    };
}

/** Whether an error is the forge refusing the token. */
function refusedToken(error) {
    return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

/** Whether an error is the forge answering that an item does not exist. */
function notFound(error) {
    return error instanceof ApiError && error.status === 404;
}

/** A readable reason for a failed request. */
function reasonOf(error) {
    return error instanceof ApiError ? `the forge answered ${error.status}` : error.message;
}

/**
 * Read the items a release stamps: its pull requests, and the closed issues
 * whose `Closes #N` lines they carry.
 *
 * A subject's number is accepted only when the forge reports that pull request
 * merged with the commit as its merge commit; any other commit, one naming a
 * missing pull request included, goes to `unmatched` and nothing the pull
 * request's body closes is read for it. Each pull request is read once.
 * An item that cannot be read is skipped, and `warning` marks a failure other
 * than the forge answering that it does not exist.
 *
 * @param {ReturnType<typeof forgeApi>} api
 * @param {{number: number, sha: string, subject: string}[]} pulls
 * @returns {Promise<{
 *   targets: {kind: string, number: number, milestone: any}[],
 *   skipped: {what: string, reason: string, warning: boolean}[],
 *   unmatched: {what: string, sha: string, subject: string, reason: string}[],
 * }>}
 */
export async function targetsOf(api, pulls) {
    const targets = [];
    const skipped = [];
    const unmatched = [];
    const accepted = new Set();
    const seen = new Set();
    const read = new Map();
    const unreadable = (what, error) => {
        if (refusedToken(error)) throw error;
        skipped.push({ what, reason: `it could not be read: ${reasonOf(error)}`, warning: !notFound(error) });
    };
    for (const pull of pulls) {
        const candidate = { what: `#${pull.number}`, sha: pull.sha, subject: pull.subject };
        if (!read.has(pull.number)) {
            try {
                read.set(pull.number, { item: await api.getPull(pull.number) });
            } catch (error) {
                read.set(pull.number, { error });
                if (!notFound(error)) unreadable(`pull request #${pull.number}`, error);
            }
        }
        const { item, error } = read.get(pull.number);
        if (error) {
            if (notFound(error)) unmatched.push({ ...candidate, reason: "the forge has no pull request with this number" });
            continue;
        }
        const mismatch = pullRequestMismatch(item, pull.sha);
        if (mismatch) {
            unmatched.push({ ...candidate, reason: mismatch });
            continue;
        }
        if (accepted.has(pull.number)) continue;
        accepted.add(pull.number);
        targets.push({ kind: "pull request", number: pull.number, milestone: item.milestone ?? null });
        for (const number of closedIssues(item.body)) {
            if (seen.has(number)) continue;
            seen.add(number);
            let issue;
            try {
                issue = await api.getIssue(number);
            } catch (error) {
                unreadable(`issue #${number}`, error);
                continue;
            }
            if (issue.pull_request) {
                skipped.push({ what: `#${number}`, reason: `#${pull.number} closes a pull request, not an issue` });
            } else if (issue.state !== "closed") {
                skipped.push({ what: `issue #${number}`, reason: "it is still open" });
            } else {
                targets.push({ kind: "issue", number, milestone: issue.milestone ?? null });
            }
        }
    }
    return { targets, skipped, unmatched };
}

/**
 * Stamp one release.
 *
 * @param {object} args
 * @param {ReturnType<typeof forgeApi>} args.api
 * @param {string} args.tag the release, and the milestone's title
 * @param {{number: number, sha: string, subject: string}[]} args.pulls the
 *   pull requests the release's commits name, each with its commit
 * @param {boolean} args.dryRun
 * @param {(line: string) => void} [args.log]
 * @returns {Promise<{
 *   milestone: string,
 *   stamped: string[],
 *   kept: string[],
 *   skipped: {what: string, reason: string, warning: boolean}[],
 *   unmatched: {what: string, sha: string, subject: string, reason: string}[],
 *   failed: {what: string, reason: string}[],
 *   wrote: boolean,
 *   dryRun: boolean,
 * }>}
 *   `stamped` lists what was stamped, or in a dry run what would be: a write
 *   counts only when the forge's answer shows the milestone on the item;
 *   `wrote` is true when any request changed the forge
 * @throws {StampError} when the milestone has no handle the forge accepts;
 *   no item is written then
 */
export async function stampRelease({ api, tag, pulls, dryRun, log = console.log }) {
    const { targets, skipped, unmatched } = await targetsOf(api, pulls);
    const stamped = [];
    const kept = [];
    const failed = [];
    const pending = [];
    for (const target of targets) {
        const what = `${target.kind} #${target.number}`;
        if (!target.milestone) pending.push(target);
        else if (target.milestone.title === tag) kept.push(`${what} (already in ${tag})`);
        else kept.push(`${what} (keeps ${target.milestone.title})`);
    }

    let milestone = (await api.listMilestones()).find((m) => m.title === tag) ?? null;
    let wrote = false;

    if (dryRun) {
        if (!milestone) log(`${NAME}: would create the milestone ${tag}`);
        for (const target of pending) stamped.push(`${target.kind} #${target.number}`);
        if (milestone?.state !== "closed") log(`${NAME}: would close the milestone ${tag}`);
        return { milestone: tag, stamped, kept, skipped, unmatched, failed, wrote, dryRun };
    }

    if (!milestone) {
        await api.createMilestone(tag);
        wrote = true;
        milestone = (await api.listMilestones()).find((m) => m.title === tag);
        if (!milestone) throw new StampError(`the milestone ${tag} was created but cannot be found`);
        log(`${NAME}: created the milestone ${tag}`);
    }
    const key = api.milestoneKey(milestone);
    if (key === null) {
        throw new StampError(`the milestone ${tag} has no handle the forge accepts, so no item is stamped; check GITHUB_SERVER_URL`);
    }

    // Items are added while the milestone is open, so a forge that refuses a
    // closed milestone on an issue still accepts them.
    if (pending.length && milestone.state === "closed") {
        await api.setMilestoneState(key, "open");
        wrote = true;
        milestone = { ...milestone, state: "open" };
    }
    for (const target of pending) {
        const what = `${target.kind} #${target.number}`;
        try {
            const answer = await api.setIssueMilestone(target.number, key);
            wrote = true;
            if (api.milestoneKey(answer?.milestone) === key) stamped.push(what);
            else failed.push({ what, reason: `the forge accepted the change but does not show the milestone ${tag} on it` });
        } catch (error) {
            if (refusedToken(error)) throw error;
            failed.push({ what, reason: reasonOf(error) });
        }
    }
    if (milestone.state !== "closed") {
        await api.setMilestoneState(key, "closed");
        wrote = true;
        log(`${NAME}: closed the milestone ${tag}`);
    }
    return { milestone: tag, stamped, kept, skipped, unmatched, failed, wrote, dryRun };
}

/**
 * The summary of one release's stamping, as lines.
 *
 * @param {Awaited<ReturnType<typeof stampRelease>>} result
 * @param {{sha: string, subject: string, reason: string}[]} commitsSkipped
 * @returns {string[]}
 */
export function summaryOf(result, commitsSkipped = []) {
    const stamp = result.dryRun ? "would stamp" : "stamped";
    const unmatched = result.unmatched ?? [];
    const counts = [
        `${stamp} ${result.stamped.length}`,
        `kept ${result.kept.length}`,
        `skipped ${result.skipped.length + commitsSkipped.length}`,
        `unmatched ${unmatched.length}`,
        `failed ${result.failed.length}`,
    ];
    const lines = [`${NAME}: ${result.milestone}: ${counts.join(", ")}`];
    for (const what of result.stamped) lines.push(`  ${stamp} ${what}`);
    for (const what of result.kept) lines.push(`  kept ${what}`);
    for (const { what, reason } of result.skipped) lines.push(`  skipped ${what}: ${reason}`);
    for (const { sha, subject, reason } of commitsSkipped) lines.push(`  skipped ${sha.slice(0, 7)} "${subject}": ${reason}`);
    if (unmatched.length) lines.push("  not stamped: number does not match a merged pull request");
    for (const { what, sha, subject, reason } of unmatched) lines.push(`    ${what} from ${sha.slice(0, 7)} "${subject}": ${reason}`);
    for (const { what, reason } of result.failed) lines.push(`  failed ${what}: ${reason}`);
    return lines;
}

/**
 * The workflow command for a warning annotation. A line break would end the
 * command, so `%`, carriage returns and newlines are escaped.
 *
 * @param {string} message
 * @returns {string}
 */
export function annotation(message) {
    const escaped = String(message).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    return `::warning title=${NAME}::${escaped}`;
}

/** Print a warning the runner shows as an annotation. */
function warn(message) {
    console.log(annotation(message));
}

/**
 * Stamp one tag, reporting every failure as a warning.
 *
 * @returns {Promise<boolean>} false when the token was refused, so a backfill stops
 */
async function stampTag({ api, cwd, tag, prev, dryRun, repo, summary }) {
    try {
        ensureTag(cwd, tag);
        if (prev) ensureTag(cwd, prev);
        const { pulls, skipped: commitsSkipped } = pullRequestsIn(commitsOf(cwd, tag, prev));
        console.log(`${NAME}: ${tag}: ${pulls.length} pull request(s) since ${prev ?? "the root"}${dryRun ? " (dry run)" : ""}`);
        const result = await stampRelease({ api, tag, pulls, dryRun });
        const lines = summaryOf(result, commitsSkipped);
        for (const line of lines) console.log(line);
        summary.push(...lines);
        for (const { what, reason, warning } of result.skipped) if (warning) warn(`${tag}: ${what} was not stamped: ${reason}`);
        for (const { what, reason } of result.failed) warn(`${tag}: ${what} was not stamped: ${reason}`);
        return true;
    } catch (error) {
        if (refusedToken(error)) {
            warn(
                `${tag}: the forge refused the token (${error.status}) on ${repo}. ` +
                    "Stamping needs a token that can write issues and pull requests (`write:issue` on Gitea); nothing more is stamped",
            );
            return false;
        }
        warn(`${tag}: stamping stopped: ${error.message}`);
        return true;
    }
}

/** Whether an environment value is the literal `true`, in any case. */
const isTrue = (value) => String(value ?? "").trim().toLowerCase() === "true";

export async function main(env = process.env, cwd = process.cwd()) {
    const repo = env.STAMP_REPOSITORY || env.GITHUB_REPOSITORY;
    const token = env.STAMP_TOKEN || undefined;
    const dryRun = isTrue(env.STAMP_DRY_RUN);
    const backfill = isTrue(env.STAMP_BACKFILL);
    const tag = (env.STAMP_TAG ?? "").trim();

    if (!repo || !env.GITHUB_API_URL) {
        warn("no repository or API address is set; this runs inside a forge workflow, or with GITHUB_API_URL and STAMP_REPOSITORY set");
        return;
    }
    if (!env.GITHUB_SERVER_URL) {
        warn(
            "GITHUB_SERVER_URL is not set, so the forge cannot be told apart and nothing is stamped; " +
                "set it to the forge's web address, as a forge workflow does",
        );
        return;
    }
    if (!token && !dryRun) {
        warn("no token is supplied; nothing is stamped");
        return;
    }
    const api = forgeApi(env, repo, token, { dryRun });
    const summary = [];

    let tags;
    try {
        tags = tagsIn(cwd);
    } catch (error) {
        warn(error.message);
        return;
    }
    if (backfill) {
        const ordered = versionTagsOldestFirst(tags);
        if (!ordered.length) console.log(`${NAME}: no version tags; nothing to backfill`);
        for (const [i, each] of ordered.entries()) {
            const ok = await stampTag({ api, cwd, tag: each, prev: ordered[i - 1] ?? null, dryRun, repo, summary });
            if (!ok) break;
        }
    } else if (!tag) {
        warn("no tag is given; nothing is stamped");
    } else {
        let prev;
        try {
            prev = previousTag(tags, tag);
        } catch (error) {
            warn(error.message);
            return;
        }
        await stampTag({ api, cwd, tag, prev, dryRun, repo, summary });
    }

    if (env.GITHUB_STEP_SUMMARY && summary.length) {
        try {
            appendFileSync(env.GITHUB_STEP_SUMMARY, ["### Release milestones", "", "```", ...summary, "```", ""].join("\n"));
        } catch (error) {
            warn(`the step summary could not be written: ${error.message}`);
        }
    }
}

if (isEntryPoint(import.meta.url)) {
    try {
        await main();
    } catch (error) {
        warn(`stamping stopped: ${error?.stack ?? error}`);
    }
    process.exitCode = 0;
}
