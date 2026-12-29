/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * The forge side of the sync: finding twins and the state issue by their
 * markers, creating twins and comments, and writing the watermark. All
 * requests go to the forge API at `GITHUB_API_URL` with the forge token.
 * @module
 */

import { ApiError, readAll, send } from "../lib/forge.mjs";
import {
    backfillCompleteBody,
    backfillPending,
    commentBody,
    isBackfillComplete,
    parseCommentMarker,
    parseIssueMarker,
    parseSince,
    SOURCE_LABEL,
    STATE_TITLE,
    stateBody,
    twinBody,
} from "./markers.mjs";

/**
 * @typedef {object} Twin
 * @property {number} number the forge issue number
 * @property {"open" | "closed"} state
 * @property {string[]} labels the label names
 * @property {number} github the GitHub issue number its marker names
 * @property {string} body the twin's body
 * @property {boolean} backfill whether its comment history is not yet fully imported
 */

/**
 * The forge side of one repository.
 *
 * @param {ReturnType<typeof import("../lib/forge.mjs").forgeOf>} forge
 * @param {string} repository the forge repository as `owner/repo`
 * @param {string} token the forge token
 * @param {import("../lib/forge.mjs").RequestOptions} [options]
 */
export function forgeTwins(forge, repository, token, options = {}) {
    const read = (path) => readAll(forge, path, token, options);
    const write = (method, path, body) => send(forge, method, path, token, body, options);

    return {
        /**
         * Every issue that carries the source label, in every state. The
         * label filter only narrows the read; twins and the state issue are
         * told apart by their markers. A twin whose body has the
         * pending-backfill line still needs its history unless one of its
         * comments records the finished import, so its comments are read.
         *
         * @param {string} githubRepository the GitHub repository the markers must name
         * @returns {Promise<{twins: Map<number, Twin>, state: {number: number, since: string | null} | null}>}
         */
        async scan(githubRepository) {
            const issues = await read(
                `/repos/${repository}/issues?state=all&type=issues&labels=${encodeURIComponent(SOURCE_LABEL)}`,
            );
            /** @type {Map<number, Twin>} */
            const twins = new Map();
            let state = null;
            for (const issue of [...issues].sort((a, b) => a.number - b.number)) {
                const marker = parseIssueMarker(issue.body);
                if (marker?.repository.toLowerCase() === githubRepository.toLowerCase()) {
                    if (twins.has(marker.number)) continue;
                    let backfill = backfillPending(issue.body);
                    if (backfill) {
                        const comments = await read(`/repos/${repository}/issues/${issue.number}/comments`);
                        backfill = !comments.some((c) => isBackfillComplete(c.body));
                    }
                    twins.set(marker.number, {
                        number: issue.number,
                        state: issue.state,
                        labels: (issue.labels ?? []).map((l) => l.name),
                        github: marker.number,
                        body: issue.body,
                        backfill,
                    });
                } else if (!marker && issue.title === STATE_TITLE && parseSince(issue.body) && !state) {
                    state = { number: issue.number, since: parseSince(issue.body) };
                }
            }
            return { twins, state };
        },

        /**
         * The id of the source label, from the organisation's labels and the
         * repository's own.
         *
         * @returns {Promise<number | null>}
         */
        async sourceLabelId() {
            const owner = repository.split("/")[0];
            const labels = [];
            try {
                labels.push(...(await read(`/orgs/${owner}/labels`)));
            } catch (err) {
                if (!(err instanceof ApiError && err.status === 404)) throw err;
            }
            labels.push(...(await read(`/repos/${repository}/labels`)));
            return labels.find((l) => l.name === SOURCE_LABEL)?.id ?? null;
        },

        /**
         * Create a twin: the GitHub title unchanged, the marked body and the
         * source label, all in one request. The body asks for the whole comment
         * history, so a crash before the completion comment leaves the backfill
         * for the next run.
         *
         * @returns {Promise<{number: number, body: string}>} the new forge issue's number and body
         */
        async createTwin(githubRepository, issue, labelId) {
            const body = twinBody(githubRepository, issue);
            const created = await write("POST", `/repos/${repository}/issues`, {
                title: issue.title,
                body,
                labels: [labelId],
            });
            return { number: created.number, body };
        },

        /**
         * Record that a twin's comment history is fully imported, with a
         * completion comment. The twin's body is left as it is.
         */
        async finishBackfill(number) {
            await write("POST", `/repos/${repository}/issues/${number}/comments`, { body: backfillCompleteBody() });
        },

        /**
         * The GitHub comment ids already imported to a twin.
         *
         * @returns {Promise<Set<number>>}
         */
        async importedCommentIds(number) {
            const ids = new Set();
            for (const comment of await read(`/repos/${repository}/issues/${number}/comments`)) {
                const id = parseCommentMarker(comment.body);
                if (id !== null) ids.add(id);
            }
            return ids;
        },

        /** Add a GitHub comment to a twin, marked with its GitHub id. */
        async addComment(number, comment) {
            await write("POST", `/repos/${repository}/issues/${number}/comments`, {
                body: commentBody(comment),
            });
        },

        /**
         * Write the watermark: into the state issue, or into a new closed one
         * that carries the source label so the next scan finds it.
         */
        async writeSince(stateIssue, since, labelId) {
            if (stateIssue) {
                await write("PATCH", `/repos/${repository}/issues/${stateIssue.number}`, {
                    body: stateBody(since),
                });
                return;
            }
            await write("POST", `/repos/${repository}/issues`, {
                title: STATE_TITLE,
                body: stateBody(since),
                labels: [labelId],
                closed: true,
            });
        },
    };
}
