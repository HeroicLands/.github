/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Runs the nightly check runner against real shell commands in a temporary
 * checkout: passing, failing, flaky, timed-out and skipped checks, the setup,
 * the log tails and the job summary, and report checks with their findings.
 *
 * @module
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
    ConfigError,
    findingsOf,
    formatDuration,
    MAX_FINDING,
    parseChecks,
    parseRetry,
    RESULT_MARKER,
    runAll,
    slugOf,
    summaryTable,
    tailOf,
} from "./run-checks.mjs";

const scratch = mkdtempSync(join(tmpdir(), "nightly-checks-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;

/** Runs the checks in a fresh checkout and returns the results with the printed lines. */
async function run(checks, extra = {}) {
    const workspace = join(scratch, `ws-${++counter}`);
    mkdirSync(join(workspace, "sub"), { recursive: true });
    const lines = [];
    const output = [];
    const env = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GITHUB_WORKSPACE: workspace,
        GITHUB_SHA: "a".repeat(40),
        NIGHTLY_OUT: join(workspace, "out"),
        NIGHTLY_CHECKS: JSON.stringify(checks),
        ...extra,
    };
    const outcome = await runAll(env, {
        print: (line) => lines.push(line),
        echo: (chunk) => output.push(chunk.toString()),
    });
    return { ...outcome, lines, output: output.join(""), workspace };
}

describe("the checks input", () => {
    test("a valid list gets the default timeout and working directory", () => {
        assert.deepEqual(parseChecks('[{"name": "Tests", "command": "npm test"}]'), [
            {
                name: "Tests",
                command: "npm test",
                timeoutMinutes: 120,
                workingDirectory: ".",
                kind: "gate",
            },
        ]);
        assert.deepEqual(
            parseChecks(
                '[{"name": "Fonts", "command": "make", "timeout-minutes": 30, "working-directory": "tools"}]',
            )[0],
            {
                name: "Fonts",
                command: "make",
                timeoutMinutes: 30,
                workingDirectory: "tools",
                kind: "gate",
            },
        );
        assert.equal(
            parseChecks('[{"name": "Refs", "command": "x", "kind": "report"}]')[0].kind,
            "report",
        );
        assert.throws(
            () => parseChecks('[{"name": "Refs", "command": "x", "kind": "warn"}]'),
            /kind must be "gate" or "report"/,
        );
        assert.equal(
            parseChecks(
                '[{"name": "Refs", "command": "x", "kind": "report", "diagnostics": "located"}]',
            )[0].diagnostics,
            "located",
        );
        assert.throws(
            () => parseChecks('[{"name": "Refs", "command": "x", "diagnostics": "located"}]'),
            /diagnostics needs kind "report"/,
        );
        assert.throws(
            () =>
                parseChecks(
                    '[{"name": "Refs", "command": "x", "kind": "report", "diagnostics": "all"}]',
                ),
            /diagnostics must be "located"/,
        );
    });

    test("an invalid list is refused with the entry named", () => {
        const cases = [
            ["not json", /not valid JSON/],
            ["[]", /at least one entry/],
            ['{"name": "a"}', /JSON array/],
            ['["npm test"]', /checks\[0\] must be an object/],
            ['[{"command": "x"}]', /checks\[0\] needs a name/],
            ['[{"name": "a"}]', /needs a command/],
            ['[{"name": "a", "command": "x", "timeout": 3}]', /unknown field "timeout"/],
            ['[{"name": "a", "command": "x", "timeout-minutes": 0}]', /positive number/],
            ['[{"name": "a", "command": "x", "timeout-minutes": "10"}]', /positive number/],
            ['[{"name": "a", "command": "x", "working-directory": "/etc"}]', /inside the checkout/],
            [
                '[{"name": "a", "command": "x", "working-directory": "../up"}]',
                /inside the checkout/,
            ],
            ['[{"name": "a", "command": "x"}, {"name": "A", "command": "y"}]', /used twice/],
            ['[{"name": "setup", "command": "x"}]', /name of the setup command/],
            ['[{"name": "two\\nlines", "command": "x"}]', /one line/],
        ];
        for (const [text, message] of cases) {
            assert.throws(
                () => parseChecks(text),
                (err) => err instanceof ConfigError && message.test(err.message),
                text,
            );
        }
    });

    test("retry is a whole number from 0 to 5 and defaults to 1", () => {
        assert.equal(parseRetry(undefined), 1);
        assert.equal(parseRetry(""), 1);
        assert.equal(parseRetry("0"), 0);
        assert.equal(parseRetry("5"), 5);
        for (const bad of ["6", "-1", "1.5", "once"])
            assert.throws(() => parseRetry(bad), ConfigError);
    });
});

describe("formatting", () => {
    test("durations read as hours, minutes and seconds", () => {
        assert.equal(formatDuration(0), "0s");
        assert.equal(formatDuration(45.4), "45s");
        assert.equal(formatDuration(1392), "23m 12s");
        assert.equal(formatDuration(3723), "1h 2m 3s");
    });

    test("a tail keeps the last lines, drops colour codes and overwrites, and redacts", () => {
        const lines = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`);
        lines.push("\x1b[31mred\x1b[0m", "progress 10%\rprogress 100%", "token=abcdef123456", "");
        const tail = tailOf(lines.join("\n"), ["supersecretvalue"], 60).split("\n");
        assert.equal(tail.length, 60);
        assert.equal(tail[0], "line 24");
        assert.deepEqual(tail.slice(-3), ["red", "progress 100%", "token=[REDACTED]"]);
        assert.equal(
            tailOf("the value supersecretvalue leaked", ["supersecretvalue"]),
            "the value [REDACTED] leaked",
        );
        assert.match(tailOf("x".repeat(600), []), /^x{500} \[cut\]$/);
    });

    test("check names become safe file names", () => {
        assert.equal(
            slugOf("Shape every lexicon form (Font lexicon guards)"),
            "shape-every-lexicon-form-font-lexicon-guards",
        );
        assert.equal(slugOf("!!!"), "check");
    });
});

describe("running the checks", () => {
    test("each check runs whatever the others did, and its result is recorded", async () => {
        const { results, failed, path, lines } = await run(
            [
                { name: "Broken", command: "echo about to fail; exit 3" },
                { name: "Fine", command: "echo all good" },
            ],
            { NIGHTLY_RETRY: "1" },
        );
        assert.equal(failed, true);
        assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), results);
        const [broken, fine] = results.checks;
        assert.equal(broken.result, "fail");
        assert.equal(broken.attempts, 2);
        assert.equal(broken.outcome, "failed (exit 3)");
        assert.equal(broken.tail, "about to fail");
        assert.equal(fine.result, "pass");
        assert.equal(fine.attempts, 1);
        assert.equal(fine.tail, "");
        assert.equal(results.sha, "a".repeat(40));
        assert.ok(lines.some((l) => l === "::group::Broken (attempt 2 of 2)"));
        assert.ok(lines.some((l) => /^Started Fine, attempt 1 of 2, at \d{4}-/.test(l)));
        assert.ok(
            lines.some((l) => /^Finished Fine, attempt 1 of 2, at .*: passed in \d+s$/.test(l)),
        );
        const marker = lines
            .filter((l) => l.startsWith(RESULT_MARKER))
            .map((l) => JSON.parse(l.slice(RESULT_MARKER.length + 1)));
        assert.deepEqual(
            marker.map(({ name, result, attempts }) => ({ name, result, attempts })),
            [
                { name: "Broken", result: "fail", attempts: 2 },
                { name: "Fine", result: "pass", attempts: 1 },
            ],
        );
    });

    test("a check that fails and then passes is flaky and does not fail the job", async () => {
        const command =
            "if [ -f marker ]; then echo second; else touch marker; echo first try broke; exit 1; fi";
        const { results, failed } = await run([{ name: "Wobbly", command }]);
        assert.equal(failed, false);
        const [wobbly] = results.checks;
        assert.equal(wobbly.result, "flaky");
        assert.equal(wobbly.attempts, 2);
        assert.equal(wobbly.outcome, "failed (exit 1)");
        assert.equal(wobbly.tail, "first try broke");
    });

    test("retry 0 runs a failing check once", async () => {
        const { results } = await run([{ name: "Once", command: "exit 1" }], {
            NIGHTLY_RETRY: "0",
        });
        assert.equal(results.checks[0].attempts, 1);
        assert.equal(results.checks[0].result, "fail");
    });

    test("a command runs under pipefail, in its working directory", async () => {
        const { results } = await run(
            [
                { name: "Pipe", command: "false | true" },
                {
                    name: "Where",
                    command: 'test "$(basename "$PWD")" = sub',
                    "working-directory": "sub",
                },
            ],
            { NIGHTLY_RETRY: "0" },
        );
        assert.equal(results.checks[0].result, "fail");
        assert.equal(results.checks[1].result, "pass");
    });

    test("a missing working directory fails the check without running it", async () => {
        const { results } = await run([
            { name: "Nowhere", command: "true", "working-directory": "missing" },
        ]);
        assert.equal(results.checks[0].result, "fail");
        assert.equal(results.checks[0].attempts, 0);
        assert.match(results.checks[0].tail, /does not exist/);
    });

    test("a check that runs past its timeout is stopped with its children", async () => {
        const started = Date.now();
        const { results } = await run(
            [
                {
                    name: "Slow",
                    command: "echo begun; sleep 30 & wait",
                    "timeout-minutes": 0.005,
                },
            ],
            { NIGHTLY_RETRY: "0" },
        );
        assert.ok(Date.now() - started < 20_000, "the command was not stopped");
        assert.equal(results.checks[0].result, "fail");
        assert.equal(results.checks[0].outcome, "timed out");
        assert.match(results.checks[0].tail, /begun[\s\S]*Timed out after 0.005 min/);
    });

    test("a failing setup skips every check and fails the job", async () => {
        const { results, failed } = await run([{ name: "Tests", command: "true" }], {
            NIGHTLY_SETUP: "echo installing; exit 2",
            NIGHTLY_RETRY: "0",
        });
        assert.equal(failed, true);
        assert.equal(results.setup.name, "Setup");
        assert.equal(results.setup.result, "fail");
        assert.equal(results.setup.tail, "installing");
        assert.equal(results.checks[0].result, "skipped");
    });

    test("a passing setup runs before the checks, in the checkout", async () => {
        const { results } = await run([{ name: "Tests", command: "test -f installed" }], {
            NIGHTLY_SETUP: "touch installed",
        });
        assert.equal(results.setup.result, "pass");
        assert.equal(results.checks[0].result, "pass");
    });

    test("the commands get the API token but not the action's own variables", async () => {
        const { results, output } = await run(
            [
                {
                    name: "Env",
                    command:
                        'echo "token=${PACKAGE_BUILD_GITHUB_API_TOKEN:-none} retry=${NIGHTLY_RETRY:-none}"; exit 1',
                },
            ],
            {
                NIGHTLY_RETRY: "0",
                PACKAGE_BUILD_GITHUB_API_TOKEN: "ghp_" + "x".repeat(36),
            },
        );
        assert.match(output, /retry=none/);
        assert.match(output, /token=ghp_x{36}/, "the command did not receive the token");
        assert.equal(results.checks[0].tail, "token=[REDACTED] retry=none");
    });

    test("an invalid configuration throws before anything runs", async () => {
        await assert.rejects(run([]), ConfigError);
    });
});

describe("report checks", () => {
    test("findings are the warning lines, cleaned, cut, redacted and kept once", () => {
        const secret = "s3cr3t-value-0123456789";
        const text = [
            "checking 12 notes",
            "warning: a.md refers to missing-item",
            "  warning: b.md refers to other-item\r",
            "\x1b[33mwarning:\x1b[0m c.md links to gone",
            "warning: a.md refers to missing-item",
            "warning:",
            `warning: token ${secret}`,
            `warning: ${"x".repeat(MAX_FINDING + 10)}`,
            "Warning: not a finding, the prefix is lower case",
            "note: warning: not at the start",
        ].join("\n");
        const { findings, total } = findingsOf(text, [secret]);
        assert.equal(total, 5);
        assert.deepEqual(findings.slice(0, 4), [
            "a.md refers to missing-item",
            "b.md refers to other-item",
            "c.md links to gone",
            "token [REDACTED]",
        ]);
        assert.equal(findings[4], `${"x".repeat(MAX_FINDING)} [cut]`);
    });

    test("a credential that straddles the length limit is redacted whole before the cut", () => {
        const secret = "s3cr3t-value-0123456789";
        const pad = "p".repeat(MAX_FINDING - 10);
        const { findings } = findingsOf(`warning: ${pad}${secret} tail`, [secret]);
        assert.equal(findings.length, 1);
        assert.ok(!findings[0].includes(secret.slice(0, 10)), "no part of the credential survives");
        assert.ok(findings[0].startsWith(`${pad}[REDACTED]`));
        const tail = tailOf(`${"q".repeat(495)}${secret}`, [secret]);
        assert.ok(!tail.includes(secret.slice(0, 5)));
        assert.match(tail, /^q{495}\[REDA \[cut\]$/);
    });

    test("a report check runs once, never fails the job, and records its findings", async () => {
        const { results, failed, lines } = await run(
            [
                {
                    name: "References",
                    command:
                        "echo 'warning: a.md refers to nothing'; echo 'warning: b.md too'; exit 1",
                    kind: "report",
                },
                { name: "Tests", command: "true" },
            ],
            { NIGHTLY_RETRY: "2" },
        );
        assert.equal(failed, false);
        const [refs, tests] = results.checks;
        assert.equal(refs.kind, "report");
        assert.equal(refs.result, "report");
        assert.equal(refs.attempts, 1);
        assert.deepEqual(refs.findings, ["a.md refers to nothing", "b.md too"]);
        assert.equal(refs.findingsTotal, 2);
        assert.equal(refs.outcome, "2 findings");
        assert.equal(refs.interrupted, false, "an exit with findings is a whole run");
        assert.equal(tests.kind, "gate");
        assert.ok(lines.some((l) => l === "::group::References (report)"));
        assert.ok(!lines.some((l) => l.startsWith("::error")));
        const marker = lines.find((l) => l.startsWith(`${RESULT_MARKER} {"name":"References"`));
        assert.match(marker, /"result":"report"/);
    });

    test("a clean report check has no findings", async () => {
        const { results } = await run([
            {
                name: "References",
                command: "echo all 40 notes resolve",
                kind: "report",
            },
        ]);
        assert.deepEqual(results.checks[0].findings, []);
        assert.equal(results.checks[0].outcome, "0 findings");
    });

    test("a report check that cannot run gets one finding that says why", async () => {
        const { results, failed } = await run([
            { name: "Missing", command: "no-such-command-here", kind: "report" },
            { name: "Crash", command: "echo boom >&2; exit 2", kind: "report" },
            {
                name: "Nowhere",
                command: "true",
                kind: "report",
                "working-directory": "absent",
            },
            {
                name: "Slow",
                command: "echo 'warning: early'; sleep 30 & wait",
                kind: "report",
                "timeout-minutes": 0.005,
            },
        ]);
        assert.equal(failed, false);
        const [missing, crash, nowhere, slow] = results.checks;
        assert.equal(missing.findings.length, 1);
        assert.match(
            missing.findings[0],
            /^report check could not run: exit 127 without a finding; the last line was: .*not found/,
        );
        assert.deepEqual(crash.findings, [
            "report check could not run: exit 2 without a finding; the last line was: boom",
        ]);
        assert.deepEqual(nowhere.findings, [
            "report check could not run: the working directory absent does not exist in the checkout",
        ]);
        assert.match(slow.findings[0], /^report check could not run: timed out after/);
        assert.equal(slow.findings[1], "early");
        assert.equal(slow.findingsTotal, 2);
        for (const entry of [missing, crash, nowhere, slow]) assert.equal(entry.interrupted, true);
    });

    test("a located report check keeps the path, any position, message and rule", async () => {
        const script = [
            "echo 'content/A.md:3:5: warning: no note is named Torch [config.exception-unused]'",
            "echo '  content/B.md:9: warning: unmatched exception [config.exception-unmatched]'",
            "echo 'content/Rules/Fire Lore.md: warning: the name map is empty [config.name-map]'",
            "echo 'warning: plain finding'",
            "echo 'content/C.md:1:1: error: broken [x.error]'",
            "echo 'not ok 3 - a failed assertion'",
            "echo 'stderr noise' >&2",
            "echo 'content/A.md:3:5: warning: no note is named Torch [config.exception-unused]'",
        ].join("; ");
        const { results, failed } = await run([
            {
                name: "Links",
                command: script,
                kind: "report",
                diagnostics: "located",
            },
        ]);
        assert.equal(failed, false);
        assert.deepEqual(results.checks[0].findings, [
            "content/A.md:3:5: no note is named Torch [config.exception-unused]",
            "content/B.md:9: unmatched exception [config.exception-unmatched]",
            "content/Rules/Fire Lore.md: the name map is empty [config.name-map]",
            "plain finding",
        ]);
        assert.equal(results.checks[0].interrupted, false);
    });

    test("without the located opt-in, a located line is not a finding", async () => {
        const { results } = await run([
            {
                name: "Links",
                command: "echo 'a.md:1:1: warning: x [r.y]'",
                kind: "report",
            },
        ]);
        assert.deepEqual(results.checks[0].findings, []);
    });

    test("a located check that fails after findings is interrupted", async () => {
        const { results, failed } = await run([
            {
                name: "Crash",
                command: "echo 'a.md:1:1: warning: x [r.y]'; echo boom >&2; exit 1",
                kind: "report",
                diagnostics: "located",
            },
            {
                name: "Missing",
                command: "no-such-command-here",
                kind: "report",
                diagnostics: "located",
            },
        ]);
        assert.equal(failed, false);
        const [crash, missing] = results.checks;
        assert.equal(crash.interrupted, true);
        assert.equal(
            crash.findings[0],
            "report check could not run: exit 1; the last line was: boom",
        );
        assert.equal(crash.findings[1], "a.md:1:1: x [r.y]");
        assert.equal(missing.interrupted, true);
        assert.equal(crash.result, "report");
    });

    test("a failing setup skips the report checks too", async () => {
        const { results } = await run([{ name: "References", command: "true", kind: "report" }], {
            NIGHTLY_SETUP: "exit 1",
            NIGHTLY_RETRY: "0",
        });
        assert.equal(results.checks[0].result, "skipped");
        assert.equal(results.checks[0].kind, "report");
    });
});

test("the summary table lists check, result, duration and attempts", () => {
    const table = summaryTable({
        setup: { name: "Setup", result: "pass", seconds: 61, attempts: 1 },
        checks: [
            { name: "Tests | all", result: "flaky", seconds: 1392, attempts: 2 },
            { name: "Fonts", result: "skipped", seconds: 0, attempts: 0 },
            {
                name: "Refs",
                result: "report",
                outcome: "3 findings",
                seconds: 5,
                attempts: 1,
            },
        ],
    });
    assert.equal(
        table,
        [
            "## Nightly checks",
            "",
            "| Check | Result | Duration | Attempts |",
            "| --- | --- | --- | --- |",
            "| Setup | passed | 1m 1s | 1 |",
            "| Tests \\| all | flaky | 23m 12s | 2 |",
            "| Fonts | skipped |  | 0 |",
            "| Refs | reported 3 findings | 5s | 1 |",
            "",
        ].join("\n"),
    );
});
