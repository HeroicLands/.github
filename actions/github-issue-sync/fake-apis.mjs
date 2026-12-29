/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Test support: an in-memory GitHub API and an in-memory Gitea, served through
 * one `fetch` that routes by host and records every request.
 *
 * The GitHub side answers the REST shapes the sync reads: `GET
 * /repos/{o}/{r}/issues` with `state` and `since` (pull requests included,
 * each with a `pull_request` key), `GET /repos/{o}/{r}/issues/comments` with
 * `since`, `GET /repos/{o}/{r}/issues/{n}/comments`, `GET
 * /repos/{o}/{r}/issues/{n}` (410 for a deleted issue, 404 for a missing one,
 * and the moved issue for a transferred one, as `fetch` gives it after
 * following the redirect), and `PATCH /repos/{o}/{r}/issues/{n}` with `state`
 * and `state_reason`. A `PATCH` to a moved issue answers 301 when the request
 * does not follow redirects; a request that follows them closes the moved
 * issue and is recorded in `movedWrites`. Every other request is refused with
 * 405.
 *
 * The Gitea side keeps issues, comments and labels, takes label ids on create,
 * filters issues by label name, and reports `X-Total-Count`. It can be set to
 * fail every comment after a number of them, as when the job dies part way,
 * and it can run a hook after each stored comment, as when a person edits an
 * issue while the job runs.
 */

export const GITHUB_HOST = "api.github.com";
export const FORGE_API = "https://git.example.org/api/v1";
export const FORGE_ENV = { GITHUB_SERVER_URL: "https://git.example.org", GITHUB_API_URL: FORGE_API };

const json = (status, body, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/**
 * @param {string} repo the repository's full name, the same on both sides
 */
export function fakeApis(repo) {
    const requests = [];
    const github = {
        issues: [],
        comments: [],
        /** Issue number to "deleted", "missing" or "moved". */
        gone: {},
        /** Reasons GitHub refuses with 422. */
        refuse: new Set(),
        /** Closes that followed a redirect to a moved issue. */
        movedWrites: [],
    };
    const forge = {
        orgLabels: [{ id: 7, name: "source/github" }, { id: 8, name: "resolution/duplicate" }, { id: 9, name: "resolution/wontfix" }],
        repoLabels: [],
        issues: [],
        comments: [],
        nextNumber: 100,
        nextComment: 5000,
        /** When set, a created issue is stored and the response fails, as when the job dies mid-request. */
        crashOnCreate: false,
        /** When set, every forge request fails with 500. */
        down: false,
        /** When set, the forge stores this many more comments and then fails each one with 502. */
        commentsBeforeFailure: Infinity,
        /** When set, called with each comment after the forge stores it. */
        afterComment: null,
    };

    const ghIssue = (i) => ({
        ...i,
        repository_url: `https://api.github.com/repos/${repo}`,
        html_url: `https://github.com/${repo}/${i.pull_request ? "pull" : "issues"}/${i.number}`,
    });

    const ghComment = (c) => ({
        ...c,
        issue_url: `https://api.github.com/repos/${repo}/issues/${c.issue}`,
        html_url: `https://github.com/${repo}/issues/${c.issue}#issuecomment-${c.id}`,
    });

    function githubRoute(method, path, query, body, redirect) {
        const base = `/repos/${repo}/issues`;
        const page = Number(query.get("page") ?? 1);
        const list = (items) => json(200, page === 1 ? items : []);
        let m;
        if (method === "GET" && path === base) {
            const state = query.get("state") ?? "open";
            const since = query.get("since");
            return list(
                github.issues
                    .filter((i) => state === "all" || i.state === state)
                    .filter((i) => !since || Date.parse(i.updated_at) >= Date.parse(since))
                    .map(ghIssue),
            );
        }
        if (method === "GET" && path === `${base}/comments`) {
            const since = query.get("since");
            return list(
                github.comments
                    .filter((c) => !since || Date.parse(c.updated_at) >= Date.parse(since))
                    .map(ghComment),
            );
        }
        if (method === "GET" && (m = path.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/))) {
            const number = Number(m[1]);
            const gone = github.gone[number];
            if (gone === "deleted") return json(410, { message: "This issue was deleted" });
            if (gone === "missing" || !github.issues.some((i) => i.number === number)) return json(404, { message: "Not Found" });
            return list(github.comments.filter((c) => c.issue === number).map(ghComment));
        }
        if ((m = path.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/))) {
            const number = Number(m[1]);
            const gone = github.gone[number];
            if (gone === "deleted") return json(410, { message: "This issue was deleted" });
            if (gone === "missing") return json(404, { message: "Not Found" });
            if (gone === "moved" && method === "PATCH") {
                if (redirect === "manual")
                    return new Response(null, { status: 301, headers: { Location: "https://api.github.com/repositories/9/issues/1" } });
                github.movedWrites.push({ number, body });
                return json(200, { number: 1, state: "closed" });
            }
            if (gone === "moved")
                return json(200, {
                    number: 1,
                    state: "open",
                    repository_url: "https://api.github.com/repos/Elsewhere/other",
                });
            const issue = github.issues.find((i) => i.number === number);
            if (!issue) return json(404, { message: "Not Found" });
            if (method === "GET") return json(200, ghIssue(issue));
            if (method === "PATCH") {
                const keys = Object.keys(body ?? {}).sort();
                if (keys.join() !== "state,state_reason") return json(422, { message: `unexpected fields ${keys}` });
                if (github.refuse.has(body.state_reason)) return json(422, { message: "Validation Failed" });
                issue.state = body.state;
                issue.state_reason = body.state_reason;
                return json(200, ghIssue(issue));
            }
        }
        return json(405, { message: `refused ${method} ${path}` });
    }

    const allLabels = () => [...forge.orgLabels, ...forge.repoLabels];

    function forgeRoute(method, path, query, body) {
        if (forge.down) return json(500, { message: "the forge is down" });
        const base = `/repos/${repo}/issues`;
        const page = Number(query.get("page") ?? 1);
        const list = (items) => json(200, page === 1 ? items : [], { "X-Total-Count": String(items.length) });
        let m;
        if (method === "GET" && path === `/orgs/${repo.split("/")[0]}/labels`) return list(forge.orgLabels);
        if (method === "GET" && path === `/repos/${repo}/labels`) return list(forge.repoLabels);
        if (method === "GET" && path === base) {
            const wanted = query.get("labels");
            return list(
                forge.issues
                    .filter((i) => query.get("state") === "all" || i.state === (query.get("state") ?? "open"))
                    .filter((i) => !wanted || i.labels.some((l) => l.name === wanted)),
            );
        }
        if (method === "POST" && path === base) {
            if (!body.labels.every(Number.isInteger)) return json(422, { message: "Gitea takes label ids" });
            const issue = {
                id: forge.nextNumber * 10,
                number: forge.nextNumber++,
                title: body.title,
                body: body.body,
                state: body.closed ? "closed" : "open",
                labels: body.labels.map((id) => allLabels().find((l) => l.id === id)),
                pull_request: null,
            };
            forge.issues.push(issue);
            if (forge.crashOnCreate) return json(502, { message: "Bad Gateway" });
            return json(201, issue);
        }
        if ((m = path.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/))) {
            const number = Number(m[1]);
            if (method === "GET") return list(forge.comments.filter((c) => c.issue === number));
            if (method === "POST") {
                if (forge.commentsBeforeFailure <= 0) return json(502, { message: "Bad Gateway" });
                forge.commentsBeforeFailure--;
                const comment = { id: forge.nextComment++, issue: number, body: body.body };
                forge.comments.push(comment);
                forge.afterComment?.(comment);
                return json(201, comment);
            }
        }
        if ((m = path.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/)) && method === "PATCH") {
            const issue = forge.issues.find((i) => i.number === Number(m[1]));
            Object.assign(issue, body);
            return json(201, issue);
        }
        return json(404, { message: `no route ${method} ${path}` });
    }

    /** @type {typeof fetch} */
    async function fakeFetch(url, init = {}) {
        const u = new URL(url);
        const method = init.method ?? "GET";
        const body = init.body ? JSON.parse(init.body) : null;
        const auth = init.headers?.Authorization ?? null;
        requests.push({ host: u.host, method, path: u.pathname, query: u.search, body, auth });
        if (u.host === GITHUB_HOST) return githubRoute(method, u.pathname, u.searchParams, body, init.redirect);
        if (`${u.origin}/api/v1` === FORGE_API) return forgeRoute(method, u.pathname.replace(/^\/api\/v1/, ""), u.searchParams, body);
        throw new Error(`a request went to an unknown host: ${u.host}`);
    }

    return { github, forge, requests, fetch: fakeFetch };
}
