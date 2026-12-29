/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * The body of the standing report issue, which lists the findings of a
 * repository's report checks.
 *
 * The reporter replaces the body each night. The body groups the findings by
 * check, marks the ones that are new since the last night, strikes the ones
 * that are gone, and keeps the counts of the last seven nights. The findings
 * the next night compares against, and the counts, travel in the body itself,
 * in a hidden comment that holds base64 JSON. When a check has more findings
 * than that comment keeps, the next night marks none of that check's findings
 * as new. When a check did not run to the end, its list is partial: no finding
 * of that check is marked resolved, and the comment keeps the check's last
 * whole list for the next night.
 * @module
 */

/** The exact title of the standing report issue. */
export const REPORT_TITLE = "Nightly reference report";

/** The labels a new report issue carries. */
export const REPORT_LABELS = ["type/task", "area/tests", "nightly-report"];

/** How many nights the history table keeps, tonight included. */
export const REPORT_HISTORY = 7;

/** The most findings listed for one check; a line after them counts the rest. */
export const MAX_LISTED = 50;

/** The most resolved findings listed for one check. */
export const MAX_RESOLVED = 20;

/** The most characters of finding text the hidden state keeps, across all checks. */
export const MAX_STATE_CHARS = 20_000;

/** The hidden comment that carries the state from one night to the next. */
const STATE_PATTERN = /<!-- nightly-report-state:([A-Za-z0-9+/=]*) -->/;

/**
 * @typedef {object} CheckState
 * @property {string[]} findings
 * @property {boolean} complete whether `findings` holds every finding of that night
 */

/**
 * @typedef {object} Night
 * @property {string} date
 * @property {string} run the run's link
 * @property {number} total
 * @property {number | null} new null when the night had nothing to compare against
 * @property {number} resolved
 */

/**
 * @typedef {object} State
 * @property {Record<string, CheckState>} checks
 * @property {Night[]} history newest first
 */

/**
 * The state an earlier body carries, or `null` when it carries none or the
 * comment cannot be read.
 *
 * @param {string | null | undefined} body
 * @returns {State | null}
 */
export function parseState(body) {
    const match = String(body ?? "").match(STATE_PATTERN);
    if (!match) return null;
    try {
        const state = JSON.parse(Buffer.from(match[1], "base64").toString("utf8"));
        if (!state || typeof state !== "object") return null;
        const checks = {};
        for (const [name, check] of Object.entries(state.checks ?? {})) {
            if (!Array.isArray(check?.findings)) continue;
            checks[name] = {
                findings: check.findings.map(String),
                complete: check.complete === true,
            };
        }
        const history = Array.isArray(state.history) ? state.history : [];
        return { checks, history };
    } catch {
        return null;
    }
}

/**
 * A report check's findings against the last night's.
 *
 * A finding is new when the last night kept every finding of the check and
 * this one is not among them. A finding is resolved when tonight's list is
 * whole and no longer holds it. Tonight's list is not whole when it was cut or
 * when the check was interrupted. An interrupted check carries the last
 * night's state forward unchanged, so the next night compares against the
 * last whole list.
 *
 * @param {{name: string, findings?: string[], findingsTotal?: number, interrupted?: boolean}} entry
 * @param {CheckState | undefined} previous
 * @returns {{name: string, findings: string[], total: number, complete: boolean,
 *   interrupted: boolean, carry: CheckState | null, fresh: string[] | null,
 *   resolved: string[], baseline: "none" | "partial" | "whole"}}
 */
export function compareCheck(entry, previous) {
    const findings = entry.findings ?? [];
    const total = entry.findingsTotal ?? findings.length;
    const interrupted = entry.interrupted === true;
    const complete = !interrupted && findings.length >= total;
    const carry = interrupted ? (previous ?? { findings: [], complete: false }) : null;
    const current = new Set(findings);
    if (!previous) {
        return {
            name: entry.name,
            findings,
            total,
            complete,
            interrupted,
            carry,
            fresh: null,
            resolved: [],
            baseline: "none",
        };
    }
    const before = new Set(previous.findings);
    return {
        name: entry.name,
        findings,
        total,
        complete,
        interrupted,
        carry,
        fresh: previous.complete ? findings.filter((f) => !before.has(f)) : null,
        resolved: complete ? previous.findings.filter((f) => !current.has(f)) : [],
        baseline: previous.complete ? "whole" : "partial",
    };
}

/**
 * The state to carry to the next night: each check's findings up to the shared
 * character budget, and the history. An interrupted check carries its last
 * night's findings instead of tonight's partial list.
 *
 * @param {ReturnType<typeof compareCheck>[]} compared
 * @param {Night[]} history newest first
 * @returns {State}
 */
export function nextState(compared, history) {
    let used = 0;
    const checks = {};
    for (const check of compared) {
        const source = check.carry ?? check;
        const whole = check.carry ? check.carry.complete : check.complete;
        const count = check.carry ? check.carry.findings.length : check.total;
        const kept = [];
        for (const finding of source.findings) {
            if (used + finding.length > MAX_STATE_CHARS) break;
            used += finding.length;
            kept.push(finding);
        }
        checks[check.name] = { findings: kept, complete: whole && kept.length === count };
    }
    return { checks, history };
}

/**
 * The night's line for the history table.
 *
 * @param {ReturnType<typeof compareCheck>[]} compared
 * @param {string} date
 * @param {string} run
 * @returns {Night}
 */
export function nightOf(compared, date, run) {
    const total = compared.reduce((sum, c) => sum + c.total, 0);
    const fresh = compared.every((c) => c.fresh)
        ? compared.reduce((sum, c) => sum + c.fresh.length, 0)
        : null;
    const resolved = compared.reduce((sum, c) => sum + c.resolved.length, 0);
    return { date, run, total, new: fresh, resolved };
}

/**
 * A finding as an inline code span, so that no mention, issue link or markup
 * inside it takes effect.
 *
 * @param {string} text
 * @returns {string}
 */
export function codeSpan(text) {
    return `\`${String(text).replace(/`/g, "'")}\``;
}

/**
 * The count line of one check.
 *
 * @param {ReturnType<typeof compareCheck>} check
 * @returns {string}
 */
function countLine(check) {
    const count = `${check.total} ${check.total === 1 ? "finding" : "findings"}`;
    if (check.interrupted) {
        return `${count}. The check did not run to the end, so this list may be partial and no finding is marked resolved.`;
    }
    if (check.fresh) return `${count}, ${check.fresh.length} new since the last night.`;
    if (check.baseline === "partial") {
        return `${count}. None is marked new, because the last night kept only part of this check's findings.`;
    }
    return `${count}. None is marked new, because no earlier night of this check is on record.`;
}

/**
 * The section of one check: its count, its findings with the new ones first,
 * and the findings resolved since the last night.
 *
 * @param {ReturnType<typeof compareCheck>} check
 * @param {string} runUrl
 * @returns {string[]}
 */
function checkLines(check, runUrl) {
    const lines = [`## ${check.name}`, ""];
    if (check.total === 0) {
        lines.push("No findings.");
    } else {
        lines.push(countLine(check), "");
        const fresh = new Set(check.fresh ?? []);
        const ordered = [
            ...check.findings.filter((f) => fresh.has(f)),
            ...check.findings.filter((f) => !fresh.has(f)),
        ];
        for (const finding of ordered.slice(0, MAX_LISTED)) {
            lines.push(
                fresh.has(finding) ? `- **new** ${codeSpan(finding)}` : `- ${codeSpan(finding)}`,
            );
        }
        const listed = Math.min(ordered.length, MAX_LISTED);
        if (check.total > listed)
            lines.push(`- and ${check.total - listed} more in the run log: ${runUrl}`);
    }
    if (check.resolved.length) {
        lines.push("", "Resolved since the last night:", "");
        for (const finding of check.resolved.slice(0, MAX_RESOLVED))
            lines.push(`- ~~${codeSpan(finding)}~~`);
        if (check.resolved.length > MAX_RESOLVED)
            lines.push(`- and ${check.resolved.length - MAX_RESOLVED} more`);
    }
    lines.push("");
    return lines;
}

/**
 * The history table, newest night first.
 *
 * @param {Night[]} history
 * @returns {string[]}
 */
function historyLines(history) {
    return [
        "## History",
        "",
        "| Night | Run | Findings | New | Resolved |",
        "| --- | --- | --- | --- | --- |",
        ...history.map(
            (night) =>
                `| ${night.date} | [run](${night.run}) | ${night.total} | ${night.new ?? "not known"} | ${night.resolved} |`,
        ),
        "",
    ];
}

/**
 * The whole body of the report issue.
 *
 * @param {object} context
 * @param {string} context.repository `owner/repo`
 * @param {string} context.runUrl
 * @param {string} context.commitUrl
 * @param {ReturnType<typeof compareCheck>[]} compared
 * @param {Night[]} history newest first, tonight included
 * @returns {string}
 */
export function reportBody(context, compared, history) {
    const total = compared.reduce((sum, c) => sum + c.total, 0);
    const state = Buffer.from(JSON.stringify(nextState(compared, history)), "utf8").toString(
        "base64",
    );
    return [
        `This issue lists the findings of the nightly report checks of ${context.repository}. Each nightly run replaces this text. A finding is a warning to review, not a failure, and it never fails a build. The workflow never closes this issue.`,
        "",
        `Run: ${context.runUrl}`,
        `Commit: ${context.commitUrl}`,
        "",
        ...(total === 0 ? ["No findings.", ""] : []),
        ...compared.flatMap((check) => checkLines(check, context.runUrl)),
        ...historyLines(history),
        `<!-- nightly-report-state:${state} -->`,
        "",
    ].join("\n");
}
