/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * A read-only GitHub client. Every request it makes is a GET to
 * `https://api.github.com`; the address is fixed, so the read token is sent
 * nowhere else. It has no way to change anything on GitHub.
 * @module
 */

import { ApiError, forgeOf, readAll, readOne } from "../lib/forge.mjs";

/** GitHub's API, the one host the read token is sent to. */
export const GITHUB_API = "https://api.github.com";

const github = forgeOf({ GITHUB_SERVER_URL: "https://github.com", GITHUB_API_URL: GITHUB_API });

/**
 * @typedef {object} GitHubReader
 * @property {(repository: string, since: string | null) => Promise<any[]>} issues
 *   the issues and pull requests updated at or after `since`, in every state;
 *   with no `since`, the open ones
 * @property {(repository: string) => Promise<any[]>} openIssues every open issue and pull request
 * @property {(repository: string, since: string | null) => Promise<any[]>} comments
 *   the repository's issue and pull-request comments updated at or after
 *   `since`, or all of them
 * @property {(repository: string, number: number) => Promise<any[]>} issueComments
 *   every comment on one issue, oldest first
 * @property {(repository: string, number: number) => Promise<any>} issue
 *   one issue, or `{gone: <reason>}` when it was deleted or moved to another repository
 */

/**
 * @param {{token?: string, fetch?: typeof fetch}} [options]
 * @returns {GitHubReader}
 */
export function githubReader({ token, fetch } = {}) {
    const opts = fetch ? { fetch } : {};
    const all = (path) => readAll(github, path, token, opts);
    return {
        issues(repository, since) {
            const query = since
                ? `state=all&sort=updated&direction=asc&since=${encodeURIComponent(since)}`
                : "state=open&sort=created&direction=asc";
            return all(`/repos/${repository}/issues?${query}`);
        },
        openIssues(repository) {
            return all(`/repos/${repository}/issues?state=open`);
        },
        comments(repository, since) {
            const query = since ? `&since=${encodeURIComponent(since)}` : "";
            return all(`/repos/${repository}/issues/comments?sort=created&direction=asc${query}`);
        },
        issueComments(repository, number) {
            return all(`/repos/${repository}/issues/${number}/comments`);
        },
        async issue(repository, number) {
            let found;
            try {
                found = await readOne(github, `/repos/${repository}/issues/${number}`, token, opts);
            } catch (err) {
                if (err instanceof ApiError && [404, 410].includes(err.status))
                    return { gone: err.status === 410 ? "deleted" : "not found" };
                throw err;
            }
            // A moved issue answers with a redirect, which fetch follows to
            // the issue in its new repository.
            const home = `${GITHUB_API}/repos/${repository}`.toLowerCase();
            if (String(found.repository_url ?? "").toLowerCase() !== home || found.number !== number)
                return { gone: "moved to another repository" };
            return found;
        },
    };
}
