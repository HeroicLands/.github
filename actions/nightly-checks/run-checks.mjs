/*
 * Copyright (c) 2026 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Run a repository's slow checks one after another, each as its own process,
 * so that one failure never hides the others.
 *
 * The checks arrive as a JSON array in `NIGHTLY_CHECKS`. An optional setup
 * command in `NIGHTLY_SETUP` runs first; when it fails, every check is
 * recorded as skipped. A failing command runs again up to `NIGHTLY_RETRY`
 * more times. A check that fails and then passes is flaky; it does not fail
 * the job.
 *
 * Every command runs under `bash --noprofile --norc -eo pipefail -c`, the
 * shell a workflow `run:` step uses, in its own process group, so a timeout
 * stops the whole tree it started. Its output goes to the job log, inside a
 * `::group::` section named after the check, and to a log file per attempt.
 * The script prints when each attempt starts and ends and how long it took,
 * and one `nightly-check-result` line per check that the reporter reads back
 * from the job logs of earlier nights.
 *
 * It writes `results.json` to `NIGHTLY_OUT`, a summary table to the job
 * summary, and the step outputs `results` (the file's path) and `failed`
 * (true when the setup or any check failed). It exits 0 after running the
 * checks, whatever they did, so the reporter always runs; it exits 1 only when
 * the configuration is invalid.
 * @module
 */

import { spawn } from "node:child_process";
import {
    appendFileSync,
    createWriteStream,
    existsSync,
    mkdirSync,
    readFileSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isEntryPoint } from "../lib/entry.mjs";
import { redact, secretValues } from "../lib/redact.mjs";

/** The marker at the start of the line that records one check's result in the job log. */
export const RESULT_MARKER = "nightly-check-result";

/** The name under which the setup command is reported. No check may use it. */
export const SETUP_NAME = "Setup";

/** Minutes a check may run when its entry names no timeout. */
export const DEFAULT_TIMEOUT_MINUTES = 120;

/** Lines of output kept from the end of a failing attempt. */
export const TAIL_LINES = 60;

/** The longest line kept in a tail; a longer one is cut and marked. */
const MAX_TAIL_LINE = 500;

/** Milliseconds between the polite stop of a timed-out command and its forced stop. */
const KILL_GRACE_MS = 30_000;

/** The fields a check entry may carry. */
const FIELDS = new Set(["name", "command", "timeout-minutes", "working-directory"]);

/** A configuration that cannot be run. */
export class ConfigError extends Error {}

/**
 * The checks of a `checks` input, validated.
 *
 * @param {string} text a JSON array of `{name, command, timeout-minutes?, working-directory?}`
 * @returns {{name: string, command: string, timeoutMinutes: number, workingDirectory: string}[]}
 * @throws {ConfigError} naming the first entry that is not valid
 */
export function parseChecks(text) {
    let list;
    try {
        list = JSON.parse(text);
    } catch (err) {
        throw new ConfigError(`checks is not valid JSON: ${err.message}`);
    }
    if (!Array.isArray(list) || list.length === 0) {
        throw new ConfigError("checks must be a JSON array with at least one entry");
    }
    const seen = new Set([SETUP_NAME.toLowerCase()]);
    return list.map((entry, i) => {
        const where = `checks[${i}]`;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            throw new ConfigError(`${where} must be an object`);
        }
        for (const key of Object.keys(entry)) {
            if (!FIELDS.has(key)) throw new ConfigError(`${where} has an unknown field "${key}"`);
        }
        const name = typeof entry.name === "string" ? entry.name.trim() : "";
        if (!name) throw new ConfigError(`${where} needs a name`);
        if (/[\r\n]/.test(name) || name.length > 100) {
            throw new ConfigError(`${where}: the name must be one line of at most 100 characters`);
        }
        if (seen.has(name.toLowerCase())) {
            throw new ConfigError(
                name.toLowerCase() === SETUP_NAME.toLowerCase()
                    ? `${where}: "${SETUP_NAME}" is the name of the setup command`
                    : `${where}: the name "${name}" is used twice`,
            );
        }
        seen.add(name.toLowerCase());
        if (typeof entry.command !== "string" || !entry.command.trim()) {
            throw new ConfigError(`${where} (${name}) needs a command`);
        }
        const minutes = entry["timeout-minutes"] ?? DEFAULT_TIMEOUT_MINUTES;
        if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
            throw new ConfigError(`${where} (${name}): timeout-minutes must be a positive number`);
        }
        const dir = entry["working-directory"] ?? ".";
        if (
            typeof dir !== "string" ||
            !dir ||
            isAbsolute(dir) ||
            relative(".", dir).startsWith("..")
        ) {
            throw new ConfigError(
                `${where} (${name}): working-directory must be a path inside the checkout`,
            );
        }
        return { name, command: entry.command, timeoutMinutes: minutes, workingDirectory: dir };
    });
}

/**
 * The retry count of the `retry` input.
 *
 * @param {string | undefined} text
 * @returns {number}
 * @throws {ConfigError} when it is not a whole number from 0 to 5
 */
export function parseRetry(text) {
    const value = text === undefined || text === "" ? 1 : Number(text);
    if (!Number.isInteger(value) || value < 0 || value > 5) {
        throw new ConfigError(`retry must be a whole number from 0 to 5, not "${text}"`);
    }
    return value;
}

/**
 * A duration as hours, minutes and seconds, such as `1h 2m 3s` or `45s`.
 *
 * @param {number} seconds
 * @returns {string}
 */
export function formatDuration(seconds) {
    const total = Math.max(0, Math.round(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h) return `${h}h ${m}m ${s}s`;
    if (m) return `${m}m ${s}s`;
    return `${s}s`;
}

/**
 * The last lines of a log, without terminal colour codes or carriage-return
 * overwrites, each cut to a readable length and redacted.
 *
 * @param {string} text
 * @param {readonly string[]} secrets exact values to redact
 * @param {number} [count]
 * @returns {string}
 */
export function tailOf(text, secrets, count = TAIL_LINES) {
    const clean = text
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
        .split("\n")
        .map((line) => line.replace(/\r$/, "").split("\r").pop());
    while (clean.length && clean[clean.length - 1] === "") clean.pop();
    const kept = clean
        .slice(-count)
        .map((line) =>
            line.length > MAX_TAIL_LINE ? `${line.slice(0, MAX_TAIL_LINE)} [cut]` : line,
        );
    return redact(kept.join("\n"), secrets);
}

/**
 * A file-name-safe form of a check name.
 *
 * @param {string} name
 * @returns {string}
 */
export function slugOf(name) {
    return (
        name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 60) || "check"
    );
}

/**
 * The outcome of one command.
 *
 * @typedef {object} Attempt
 * @property {number | null} exitCode
 * @property {string | null} signal
 * @property {boolean} timedOut
 * @property {number} seconds
 * @property {string} log the path of the attempt's log file
 */

/**
 * Run one command in its own process group, writing its output to the job log
 * and to a file, and stop the whole group when the timeout passes.
 *
 * @param {object} options
 * @param {string} options.command
 * @param {string} options.cwd
 * @param {number} options.timeoutMinutes
 * @param {string} options.log the file the output is written to
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {(chunk: Buffer) => void} [options.echo] where the output is echoed; the job log by default
 * @param {(handle: {stop: () => void} | null) => void} [options.track] told of the running command, for a cancelled job
 * @returns {Promise<Attempt>}
 */
export function runCommand({ command, cwd, timeoutMinutes, log, env = process.env, echo, track }) {
    const write = echo ?? ((chunk) => process.stdout.write(chunk));
    return new Promise((done) => {
        const started = Date.now();
        const file = createWriteStream(log);
        const child = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", command], {
            cwd,
            env,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let timedOut = false;
        let killer;
        const signalGroup = (signal) => {
            try {
                process.kill(-child.pid, signal);
            } catch {
                // The group has already exited.
            }
        };
        const stop = () => {
            signalGroup("SIGTERM");
            killer = setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
            killer.unref?.();
        };
        track?.({ stop });
        const timer = setTimeout(() => {
            timedOut = true;
            write(Buffer.from(`\nTimed out after ${timeoutMinutes} min; stopping the command.\n`));
            stop();
        }, timeoutMinutes * 60_000);
        const onData = (chunk) => {
            write(chunk);
            file.write(chunk);
        };
        child.stdout.on("data", onData);
        child.stderr.on("data", onData);
        const finish = (exitCode, signal) => {
            clearTimeout(timer);
            if (killer) clearTimeout(killer);
            track?.(null);
            if (timedOut) file.write(`\nTimed out after ${timeoutMinutes} min.\n`);
            file.end(() =>
                done({ exitCode, signal, timedOut, seconds: (Date.now() - started) / 1000, log }),
            );
        };
        child.on("error", (err) => {
            const text = `could not start bash: ${err.message}\n`;
            write(Buffer.from(text));
            file.write(text);
            finish(127, null);
        });
        child.on("close", (code, signal) => finish(code, signal));
    });
}

/**
 * How an attempt ended, in words.
 *
 * @param {Attempt} attempt
 * @returns {string}
 */
export function outcomeOf(attempt) {
    if (attempt.timedOut) return "timed out";
    if (attempt.exitCode === 0) return "passed";
    if (attempt.signal) return `failed (signal ${attempt.signal})`;
    return `failed (exit ${attempt.exitCode})`;
}

/**
 * Run one check, retrying a failure, and decide its result.
 *
 * @param {object} check
 * @param {string} check.name
 * @param {string} check.command
 * @param {number} check.timeoutMinutes
 * @param {string} check.workingDirectory
 * @param {object} options
 * @param {number} options.retry
 * @param {string} options.out the directory for the log files
 * @param {string} options.workspace the checkout the working directory is inside
 * @param {readonly string[]} options.secrets
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {(line: string) => void} [options.print]
 * @param {(chunk: Buffer) => void} [options.echo]
 * @param {(handle: {stop: () => void} | null) => void} [options.track]
 * @returns {Promise<object>} the check's entry in `results.json`
 */
export async function runCheck(check, options) {
    const print = options.print ?? ((line) => console.log(line));
    const cwd = resolve(options.workspace, check.workingDirectory);
    const base = {
        name: check.name,
        command: check.command,
        workingDirectory: check.workingDirectory,
        timeoutMinutes: check.timeoutMinutes,
    };
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
        const message = `The working directory ${check.workingDirectory} does not exist in the checkout.`;
        print(`::error title=${check.name}::${message}`);
        const entry = {
            ...base,
            result: "fail",
            attempts: 0,
            seconds: 0,
            outcome: "not started",
            tail: message,
        };
        print(resultLine(entry));
        return entry;
    }
    const attempts = [];
    const total = options.retry + 1;
    for (let n = 1; n <= total; n++) {
        const log = join(options.out, `${slugOf(check.name)}.attempt-${n}.log`);
        print(`::group::${check.name} (attempt ${n} of ${total})`);
        print(
            `Started ${check.name}, attempt ${n} of ${total}, at ${new Date().toISOString()}: ${check.command}`,
        );
        const attempt = await runCommand({
            command: check.command,
            cwd,
            timeoutMinutes: check.timeoutMinutes,
            log,
            env: options.env,
            echo: options.echo,
            track: options.track,
        });
        print("::endgroup::");
        print(
            `Finished ${check.name}, attempt ${n} of ${total}, at ${new Date().toISOString()}: ${outcomeOf(attempt)} in ${formatDuration(attempt.seconds)}`,
        );
        attempts.push(attempt);
        if (attempt.exitCode === 0 && !attempt.timedOut) break;
        if (n < total)
            print(
                `::warning title=${check.name}::Attempt ${n} ${outcomeOf(attempt)}; running it again.`,
            );
    }
    const last = attempts[attempts.length - 1];
    const passed = last.exitCode === 0 && !last.timedOut;
    const result = !passed ? "fail" : attempts.length > 1 ? "flaky" : "pass";
    // The tail of the attempt that failed: the last one for a failure, the
    // first failed one for a flaky pass.
    const failed =
        result === "fail" ? last : result === "flaky" ? attempts[attempts.length - 2] : null;
    const entry = {
        ...base,
        result,
        attempts: attempts.length,
        seconds: Math.round(last.seconds),
        outcome: outcomeOf(failed ?? last),
        tail: failed ? tailOf(readFileSync(failed.log, "utf8"), options.secrets) : "",
    };
    if (result === "fail")
        print(
            `::error title=${check.name}::${check.name} ${entry.outcome} after ${entry.attempts} attempts.`,
        );
    print(resultLine(entry));
    return entry;
}

/**
 * The job-log line that records a check's result for later nights.
 *
 * @param {{name: string, result: string, seconds: number, attempts: number}} entry
 * @returns {string}
 */
export function resultLine(entry) {
    return `${RESULT_MARKER} ${JSON.stringify({
        name: entry.name,
        result: entry.result,
        seconds: entry.seconds,
        attempts: entry.attempts,
    })}`;
}

/** The words for each result in the summary table. */
const RESULT_WORDS = { pass: "passed", fail: "failed", flaky: "flaky", skipped: "skipped" };

/**
 * The job summary table: check, result, duration and attempts.
 *
 * @param {{setup: object | null, checks: object[]}} results
 * @returns {string}
 */
export function summaryTable(results) {
    const escape = (text) => String(text).replace(/\|/g, "\\|");
    const rows = [results.setup, ...results.checks].filter(Boolean).map((entry) => {
        const duration = entry.result === "skipped" ? "" : formatDuration(entry.seconds);
        return `| ${escape(entry.name)} | ${RESULT_WORDS[entry.result]} | ${duration} | ${entry.attempts} |`;
    });
    return [
        "## Nightly checks",
        "",
        "| Check | Result | Duration | Attempts |",
        "| --- | --- | --- | --- |",
        ...rows,
        "",
    ].join("\n");
}

/**
 * Run the setup and the checks and write the results.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {object} [io]
 * @param {(line: string) => void} [io.print]
 * @param {(chunk: Buffer) => void} [io.echo]
 * @returns {Promise<{results: object, path: string, failed: boolean}>}
 * @throws {ConfigError} when the inputs are not valid
 */
export async function runAll(env, io = {}) {
    const checks = parseChecks(env.NIGHTLY_CHECKS ?? "");
    const retry = parseRetry(env.NIGHTLY_RETRY);
    const workspace = env.GITHUB_WORKSPACE || process.cwd();
    const out = env.NIGHTLY_OUT || join(env.RUNNER_TEMP || workspace, "nightly-checks");
    mkdirSync(out, { recursive: true });
    const secrets = secretValues(env);
    // The commands never see the reporter's token or the action's own inputs.
    const childEnv = Object.fromEntries(
        Object.entries(env).filter(([name]) => !/^(NIGHTLY_|INPUT_)/.test(name)),
    );

    // A cancelled job stops the running command's group and runs no more
    // checks; the report does not run on a cancelled job.
    let current = null;
    const onSignal = (signal) => {
        current?.stop();
        process.exit(signal === "SIGINT" ? 130 : 143);
    };
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
    const shared = {
        retry,
        out,
        workspace,
        secrets,
        env: childEnv,
        print: io.print,
        echo: io.echo,
        track: (handle) => (current = handle),
    };

    const startedAt = new Date().toISOString();
    let setup = null;
    const setupCommand = (env.NIGHTLY_SETUP ?? "").trim();
    if (setupCommand) {
        setup = await runCheck(
            {
                name: SETUP_NAME,
                command: setupCommand,
                timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
                workingDirectory: ".",
            },
            shared,
        );
    }
    const entries = [];
    for (const check of checks) {
        if (setup?.result === "fail") {
            entries.push({
                name: check.name,
                command: check.command,
                workingDirectory: check.workingDirectory,
                timeoutMinutes: check.timeoutMinutes,
                result: "skipped",
                attempts: 0,
                seconds: 0,
                outcome: "skipped: the setup failed",
                tail: "",
            });
            continue;
        }
        entries.push(await runCheck(check, shared));
    }
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);

    const results = {
        version: 1,
        startedAt,
        finishedAt: new Date().toISOString(),
        sha: env.GITHUB_SHA ?? "",
        retry,
        setup,
        checks: entries,
    };
    const path = join(out, "results.json");
    writeFileSync(path, `${JSON.stringify(results, null, 2)}\n`);
    const failed = setup?.result === "fail" || entries.some((entry) => entry.result === "fail");
    return { results, path, failed };
}

/** Run as the action's step: write the outputs and the summary. */
async function main() {
    const env = process.env;
    try {
        const { results, path, failed } = await runAll(env);
        if (env.GITHUB_STEP_SUMMARY)
            appendFileSync(env.GITHUB_STEP_SUMMARY, `${summaryTable(results)}\n`);
        if (env.GITHUB_OUTPUT)
            appendFileSync(env.GITHUB_OUTPUT, `results=${path}\nfailed=${failed}\n`);
        console.log(summaryTable(results));
    } catch (err) {
        if (!(err instanceof ConfigError)) throw err;
        console.log(`::error title=nightly checks::${err.message}`);
        process.exitCode = 1;
    }
}

if (isEntryPoint(import.meta.url)) await main();
