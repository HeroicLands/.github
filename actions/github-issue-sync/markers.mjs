/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * The hidden markers that are the sync's only state, and the forge text built
 * around imported GitHub text.
 *
 * A forge twin's body starts with `<!-- github-issue: <owner>/<repo>#<n> -->`.
 * A twin's second line is `<!-- github-issue-backfill: pending -->`: the twin
 * gets the issue's whole comment history. The line stays in the body. Once
 * every comment is in, the run adds a comment that starts with
 * `<!-- github-backfill: complete -->`. A twin with the pending line and no
 * such comment still needs its history, so a run that dies during the import
 * leaves the import for the next run to finish. The sync never edits a twin's
 * body after creating it.
 * An imported comment starts with `<!-- github-comment: <id> -->`, where the id
 * is GitHub's comment id. The state issue's body holds
 * `<!-- github-issue-sync-since: <ISO time> -->`, the watermark. Each marker is
 * written in the same request that creates the text, so no crash can leave a
 * twin or a comment without one.
 *
 * Imported titles, bodies and comments are kept exactly as written: the header
 * line and a rule are placed above the text, and nothing in the text changes.
 * @module
 */

/** The label every twin carries. It marks the twin's text as untrusted. */
export const SOURCE_LABEL = "source/github";

/** The title of the issue whose body holds the watermark. */
export const STATE_TITLE = "GitHub issue sync state";

/** Minutes subtracted from the watermark, so an item written during a run is read again. */
export const OVERLAP_MINUTES = 5;

const ISSUE_MARKER = /^<!-- github-issue: ([\w.-]+\/[\w.-]+)#(\d+) -->/;
const BACKFILL_LINE = "<!-- github-issue-backfill: pending -->";
const PENDING = /^(<!-- github-issue: [\w.-]+\/[\w.-]+#\d+ -->\n)<!-- github-issue-backfill: pending -->\n/;
const COMPLETE_MARKER = "<!-- github-backfill: complete -->";
const COMMENT_MARKER = /^<!-- github-comment: (\d+) -->/;
const SINCE_MARKER = /<!-- github-issue-sync-since: (\d{4}-\d\d-\d\dT[\d:.]+Z) -->/;

/**
 * The GitHub issue a twin's body names, or `null` for a body without the marker.
 *
 * @param {string | null | undefined} body
 * @returns {{repository: string, number: number} | null}
 */
export function parseIssueMarker(body) {
    const m = ISSUE_MARKER.exec(body ?? "");
    return m ? { repository: m[1], number: Number(m[2]) } : null;
}

/**
 * Whether a twin's body asks for its whole comment history. The completion
 * comment, not the body, says whether that import is finished.
 *
 * @param {string | null | undefined} body
 * @returns {boolean}
 */
export function backfillPending(body) {
    return PENDING.test(body ?? "");
}

/**
 * Whether a forge comment's body is the completion comment of a backfill.
 *
 * @param {string | null | undefined} body
 * @returns {boolean}
 */
export function isBackfillComplete(body) {
    return (body ?? "").startsWith(COMPLETE_MARKER);
}

/**
 * The body of the comment that records a finished backfill.
 *
 * @returns {string}
 */
export function backfillCompleteBody() {
    return [COMPLETE_MARKER, "The GitHub issue sync has imported this issue's whole comment history."].join("\n");
}

/**
 * The GitHub comment id a forge comment's body names, or `null`.
 *
 * @param {string | null | undefined} body
 * @returns {number | null}
 */
export function parseCommentMarker(body) {
    const m = COMMENT_MARKER.exec(body ?? "");
    return m ? Number(m[1]) : null;
}

/**
 * The watermark in the state issue's body, or `null`.
 *
 * @param {string | null | undefined} body
 * @returns {string | null}
 */
export function parseSince(body) {
    return SINCE_MARKER.exec(body ?? "")?.[1] ?? null;
}

/**
 * The body of a new twin: the marker, the pending-backfill line, a header naming the reporter and linking the
 * original, a rule, and the GitHub body unchanged.
 *
 * @param {string} repository the GitHub repository as `owner/repo`
 * @param {{number: number, html_url: string, body?: string | null, user?: {login?: string} | null}} issue
 * @returns {string}
 */
export function twinBody(repository, issue) {
    const login = issue.user?.login ?? "ghost";
    return [
        `<!-- github-issue: ${repository}#${issue.number} -->`,
        BACKFILL_LINE,
        `Reported on GitHub by @${login}: ${issue.html_url}`,
        "",
        "---",
        "",
        issue.body ?? "",
    ].join("\n");
}

/**
 * The body of an imported comment: the marker, a header naming the author and
 * linking the original comment, a rule, and the GitHub text unchanged.
 *
 * @param {{id: number, html_url: string, body?: string | null, user?: {login?: string} | null}} comment
 * @returns {string}
 */
export function commentBody(comment) {
    const login = comment.user?.login ?? "ghost";
    return [
        `<!-- github-comment: ${comment.id} -->`,
        `Comment by @${login} on GitHub: ${comment.html_url}`,
        "",
        "---",
        "",
        comment.body ?? "",
    ].join("\n");
}

/**
 * The body of the state issue for a watermark.
 *
 * @param {string} since an ISO time
 * @returns {string}
 */
export function stateBody(since) {
    return [
        `<!-- github-issue-sync-since: ${since} -->`,
        "The GitHub issue sync keeps its watermark in this issue. Leave it closed and unedited.",
    ].join("\n");
}

/**
 * The `since` a GitHub list is read from: the watermark minus the overlap.
 *
 * @param {string} watermark an ISO time
 * @returns {string}
 */
export function sinceOf(watermark) {
    return new Date(Date.parse(watermark) - OVERLAP_MINUTES * 60_000).toISOString();
}
