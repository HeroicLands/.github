/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Builds the standing report body from fixtures: the comparison with the last
 * night, the hidden state and its budget, and the markup of a finding.
 *
 * @module
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
    codeSpan,
    compareCheck,
    MAX_RESOLVED,
    MAX_STATE_CHARS,
    nextState,
    nightOf,
    parseState,
    REPORT_LABELS,
    REPORT_TITLE,
    reportBody,
} from "./standing-report.mjs";

const context = {
    repository: "HeroicLands/demo",
    runUrl: "https://git.example.org/HeroicLands/demo/actions/runs/9",
    commitUrl: "[cccccccccc](https://git.example.org/HeroicLands/demo/commit/c)",
};

const entry = (name, findings, total = findings.length) => ({
    name,
    findings,
    findingsTotal: total,
});

describe("the comparison with the last night", () => {
    test("with no earlier record nothing is new and nothing is resolved", () => {
        const check = compareCheck(entry("Refs", ["a"]), undefined);
        assert.equal(check.fresh, null);
        assert.deepEqual(check.resolved, []);
        assert.equal(check.baseline, "none");
    });

    test("a whole earlier list marks the new findings and the resolved ones", () => {
        const check = compareCheck(entry("Refs", ["b", "c"]), {
            findings: ["a", "b"],
            complete: true,
        });
        assert.deepEqual(check.fresh, ["c"]);
        assert.deepEqual(check.resolved, ["a"]);
    });

    test("a partial earlier list marks nothing new but still finds the resolved", () => {
        const check = compareCheck(entry("Refs", ["b", "c"]), {
            findings: ["a", "b"],
            complete: false,
        });
        assert.equal(check.fresh, null);
        assert.equal(check.baseline, "partial");
        assert.deepEqual(check.resolved, ["a"]);
    });

    test("a partial list tonight resolves nothing, because the rest may hold it", () => {
        const check = compareCheck(entry("Refs", ["b"], 9), { findings: ["a"], complete: true });
        assert.deepEqual(check.resolved, []);
        assert.equal(check.complete, false);
    });

    test("a night's counts are unknown when any check had nothing to compare against", () => {
        const known = compareCheck(entry("A", ["x"]), { findings: [], complete: true });
        const unknown = compareCheck(entry("B", ["y", "z"]), undefined);
        assert.deepEqual(nightOf([known, unknown], "2026-12-24", "r"), {
            date: "2026-12-24",
            run: "r",
            total: 3,
            new: null,
            resolved: 0,
        });
        assert.equal(nightOf([known], "2026-12-24", "r").new, 1);
    });

    test("an interrupted check keeps the last whole list and marks nothing resolved", () => {
        const previous = { findings: ["a", "b", "c"], complete: true };
        const interrupted = {
            ...entry("Refs", ["report check could not run: timed out after 2m 0s", "a"]),
            interrupted: true,
        };
        const check = compareCheck(interrupted, previous);
        assert.equal(check.complete, false);
        assert.deepEqual(check.resolved, []);
        assert.equal(nightOf([check], "2026-12-24", "r").resolved, 0);
        const body = reportBody(context, [check], []);
        assert.ok(!body.includes("Resolved since the last night"));
        assert.match(body, /did not run to the end, so this list may be partial/);
        assert.deepEqual(parseState(body).checks.Refs, previous);

        const next = compareCheck(entry("Refs", ["a", "b"]), parseState(body).checks.Refs);
        assert.deepEqual(
            next.resolved,
            ["c"],
            "the next whole night compares with the last whole list",
        );
        assert.deepEqual(next.fresh, []);
    });

    test("an interrupted first night leaves a partial state with no findings", () => {
        const check = compareCheck({ ...entry("Refs", ["x"]), interrupted: true }, undefined);
        assert.deepEqual(nextState([check], []).checks.Refs, { findings: [], complete: false });
    });
});

describe("the hidden state", () => {
    test("a body's state reads back as it was written", () => {
        const compared = [compareCheck(entry("Refs", ["a --> b", "c"]), undefined)];
        const history = [nightOf(compared, "2026-12-24", context.runUrl)];
        const state = parseState(reportBody(context, compared, history));
        assert.deepEqual(state.checks, { Refs: { findings: ["a --> b", "c"], complete: true } });
        assert.deepEqual(state.history, history);
    });

    test("a body without state, or with a broken one, has none", () => {
        assert.equal(parseState("hand-written text"), null);
        assert.equal(parseState(null), null);
        assert.equal(parseState("<!-- nightly-report-state:bm90IGpzb24= -->"), null);
    });

    test("the findings kept stop at the character budget, and the check is partial", () => {
        const long = "x".repeat(MAX_STATE_CHARS / 2);
        const compared = [
            compareCheck(entry("A", [long, `${long}y`]), undefined),
            compareCheck(entry("B", ["short"]), undefined),
        ];
        const state = nextState(compared, []);
        assert.deepEqual(state.checks.A, { findings: [long], complete: false });
        assert.deepEqual(state.checks.B, { findings: ["short"], complete: true });
    });
});

describe("the body", () => {
    test("a finding is a code span with no backticks of its own", () => {
        assert.equal(codeSpan("a `b` @c #1"), "`a 'b' @c #1`");
    });

    test("the resolved list is cut with a count", () => {
        const before = Array.from({ length: MAX_RESOLVED + 3 }, (_, i) => `gone ${i}`);
        const compared = [compareCheck(entry("Refs", []), { findings: before, complete: true })];
        const body = reportBody(context, compared, []);
        assert.equal((body.match(/^- ~~/gm) ?? []).length, MAX_RESOLVED);
        assert.ok(body.includes("- and 3 more\n"));
        assert.match(body, /^No findings\.$/m);
    });

    test("each check has its own section, in the order the checks ran", () => {
        const compared = [
            compareCheck(entry("Links", ["l"]), undefined),
            compareCheck(entry("Items", []), undefined),
        ];
        const body = reportBody(context, compared, []);
        assert.ok(body.indexOf("## Links") < body.indexOf("## Items"));
        assert.match(body, /## Items\n\nNo findings\./);
        assert.ok(
            !/^No findings\.\n\n## Links/m.test(body),
            "a night with findings has no top line",
        );
    });

    test("the title and labels are the ones the registry and the queue read", () => {
        assert.equal(REPORT_TITLE, "Nightly reference report");
        assert.deepEqual(REPORT_LABELS, ["type/task", "area/tests", "nightly-report"]);
    });
});
