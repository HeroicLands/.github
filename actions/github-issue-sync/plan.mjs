/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * The GitHub closes a run plans for its linked issues. Only a close goes back
 * to GitHub:
 *
 * - The twin is closed and the GitHub issue is open: close the GitHub issue.
 *   The reason is `duplicate` when the twin has a `duplicate` label,
 *   `not_planned` when it has a `wontfix` label, and `completed` otherwise. A
 *   label matches by the part after its last `/`, so `resolution/duplicate`
 *   counts.
 * - The twin is open and the GitHub issue is closed: nothing is written. A
 *   reopened twin leaves its GitHub issue closed.
 * - The twin is open and the GitHub issue was deleted or moved: the link is
 *   dead. It is reported, and nothing is written.
 *
 * The plan is data. Only `actions/github-issue-close` applies it.
 * @module
 */

/** The most closes one run applies when the caller sets no limit. */
export const DEFAULT_MAX_CLOSES = 25;

/**
 * @typedef {object} StateChange
 * @property {string} repository the GitHub repository as `owner/repo`
 * @property {number} number the GitHub issue number
 * @property {"closed"} state the state to set
 * @property {"completed" | "not_planned" | "duplicate"} reason
 * @property {number} twin the forge issue number
 * @property {string} why a line for the report
 */

/**
 * The reason a GitHub issue is closed with, from its twin's label names.
 *
 * @param {readonly string[]} labels
 * @returns {"completed" | "not_planned" | "duplicate"}
 */
export function closeReason(labels) {
    const names = labels.map((name) => name.split("/").pop());
    if (names.includes("duplicate")) return "duplicate";
    if (names.includes("wontfix")) return "not_planned";
    return "completed";
}

/**
 * The closes for one repository's linked issues, and its dead links.
 *
 * @param {string} repository the GitHub repository
 * @param {Map<number, import("./forge-twins.mjs").Twin>} twins keyed by GitHub issue number
 * @param {Set<number>} open the numbers of the open GitHub issues
 * @param {import("./github-read.mjs").GitHubReader} reader
 * @returns {Promise<{changes: StateChange[], dead: {number: number, twin: number, why: string}[]}>}
 */
export async function stateChanges(repository, twins, open, reader) {
    const changes = [];
    const dead = [];
    for (const twin of twins.values()) {
        const base = { repository, number: twin.github, twin: twin.number };
        if (twin.state === "closed" && open.has(twin.github)) {
            changes.push({ ...base, state: "closed", reason: closeReason(twin.labels), why: "the twin is closed" });
            continue;
        }
        if (twin.state !== "open" || open.has(twin.github)) continue;
        // An open twin whose GitHub issue is not open: only a gone issue is reported.
        const issue = await reader.issue(repository, twin.github);
        if (issue.gone) dead.push({ number: twin.github, twin: twin.number, why: issue.gone });
    }
    return { changes, dead };
}

/**
 * The changes a run may apply: all of them, or none when the closes exceed the cap.
 *
 * @param {readonly StateChange[]} changes
 * @param {number} maxCloses
 * @returns {{changes: StateChange[], closes: number, over: boolean}}
 */
export function capped(changes, maxCloses) {
    const closes = changes.filter((c) => c.state === "closed").length;
    const over = closes > maxCloses;
    return { changes: over ? [] : [...changes], closes, over };
}

/**
 * The cap from its configured text: a whole number from 0 up, or the default when empty.
 *
 * @param {string | undefined} text
 * @returns {number}
 * @throws {Error} on any other text
 */
export function parseMaxCloses(text) {
    if (text === undefined || text === "") return DEFAULT_MAX_CLOSES;
    if (!/^\d+$/.test(text.trim())) throw new Error(`max-closes must be a whole number, not "${text}"`);
    return Number(text.trim());
}
