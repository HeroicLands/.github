/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * The one way the GitHub issue sync writes to GitHub: close an issue, with a
 * reason. The request body holds `state: "closed"` and `state_reason` and
 * nothing else, so it cannot reopen an issue, post, edit or create any text,
 * or create an issue. The address is fixed to `https://api.github.com`, so the
 * write token is sent nowhere else.
 *
 * The request never follows a redirect. GitHub answers with a redirect for an
 * issue that moved to another repository, and following it would close an
 * issue outside the repository the plan names. A redirect is therefore an
 * error whose status is the 3xx status GitHub sent.
 * @module
 */

import { ApiError, forgeOf } from "../lib/forge.mjs";

const github = forgeOf({ GITHUB_SERVER_URL: "https://github.com", GITHUB_API_URL: "https://api.github.com" });

/** The reasons GitHub accepts for a close. */
const REASONS = ["completed", "not_planned", "duplicate"];

/** The text of an error response, or a note when it cannot be read. */
async function errorBody(res) {
    try {
        return await res.text();
    } catch {
        return "(response body unreadable)";
    }
}

/**
 * Close a GitHub issue with a reason.
 *
 * @param {{repository: string, number: number, reason: string}} change
 * @param {{token: string, fetch?: typeof fetch}} options
 * @returns {Promise<void>}
 * @throws {Error} on a repository, number or reason it does not accept
 * @throws {import("../lib/forge.mjs").ApiError} when GitHub refuses the close,
 *   or answers with a redirect; a redirect's status is 3xx
 */
export async function closeIssue({ repository, number, reason }, { token, fetch }) {
    if (!/^(?!\.\.?\/)[\w.-]+\/(?!\.\.?$)[\w.-]+$/.test(repository ?? "")) throw new Error(`not a repository: ${repository}`);
    if (!Number.isSafeInteger(number) || number < 1) throw new Error(`not an issue number: ${number}`);
    if (!REASONS.includes(reason)) throw new Error(`not a close reason GitHub accepts: ${reason}`);
    if (!token) throw new Error("no GitHub write token was given");
    const path = `/repos/${repository}/issues/${number}`;
    const res = await (fetch ?? globalThis.fetch)(`${github.api}${path}`, {
        method: "PATCH",
        headers: { ...github.headers(token), "Content-Type": "application/json" },
        body: JSON.stringify({ state: "closed", state_reason: reason }),
        redirect: "manual",
    });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400))
        throw new ApiError("PATCH", path, res.status || 302, "a redirect, which the close does not follow");
    if (!res.ok) throw new ApiError("PATCH", path, res.status, await errorBody(res));
}
