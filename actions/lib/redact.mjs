/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Redaction of anything in a log that looks like a credential, applied before
 * a log tail leaves the job in an issue or a file.
 *
 * Two kinds of text are replaced with `[REDACTED]`. The first is the exact
 * value of every environment variable whose name marks it as a credential,
 * such as `RELEASE_BOT_TOKEN` or `NPM_PASSWORD`. The second is any text with a
 * credential's shape: a known token prefix, an `Authorization` header, a
 * `token=` or `password:` pair, the password in a URL, or a private key block.
 * A bare 40-character hexadecimal string is left alone, because a commit SHA
 * has the same shape as a Gitea token; a Gitea token is caught by its variable
 * value or by the name in front of it.
 * @module
 */

/** The text that takes the place of a redacted value. */
export const REDACTED = "[REDACTED]";

/** An environment variable name that marks its value as a credential. */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|AUTH)/i;

/** The shortest variable value treated as a credential; shorter ones are too common as text. */
const MIN_SECRET_LENGTH = 8;

/** Patterns of credential-shaped text, each replaced whole or in its marked part. */
const PATTERNS = [
    // PEM private key blocks, whole.
    {
        re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
        to: REDACTED,
    },
    // GitHub, npm, GitLab, Slack and AWS token shapes.
    { re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, to: REDACTED },
    { re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, to: REDACTED },
    { re: /\bnpm_[A-Za-z0-9]{30,}/g, to: REDACTED },
    { re: /\bglpat-[A-Za-z0-9_-]{20,}/g, to: REDACTED },
    { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, to: REDACTED },
    { re: /\bAKIA[0-9A-Z]{16}\b/g, to: REDACTED },
    // An Authorization header or a bearer credential: the scheme stays.
    { re: /\b(Authorization\s*[:=]\s*)(?:(Bearer|Basic|token)\s+)?\S+/gi, to: authorization },
    {
        re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g,
        to: (_, scheme) => `${scheme} ${REDACTED}`,
    },
    // The password of a URL with credentials.
    {
        re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi,
        to: (_, head) => `${head}${REDACTED}@`,
    },
    // A name that marks a credential, then `=` or `:`, then the value.
    {
        re: /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|access[_-]?key)["']?\s*[:=]\s*["']?)([^\s"',;]{4,})/gi,
        to: (_, head) => `${head}${REDACTED}`,
    },
];

/** The replacement of an Authorization header, keeping its name and scheme. */
function authorization(_, head, scheme) {
    return `${head}${scheme ? `${scheme} ` : ""}${REDACTED}`;
}

/**
 * The values in an environment that are credentials by the name they are kept
 * under, longest first so a value that contains another is replaced whole.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function secretValues(env = process.env) {
    const values = new Set();
    for (const [name, value] of Object.entries(env)) {
        if (typeof value !== "string" || value.length < MIN_SECRET_LENGTH) continue;
        if (SECRET_NAME.test(name)) values.add(value);
    }
    return [...values].sort((a, b) => b.length - a.length);
}

/**
 * The text with every credential replaced by `[REDACTED]`.
 *
 * @param {string} text
 * @param {readonly string[]} [values] exact values to replace, as `secretValues` returns
 * @returns {string}
 */
export function redact(text, values = []) {
    let out = String(text);
    for (const value of values) {
        if (value) out = out.split(value).join(REDACTED);
    }
    for (const { re, to } of PATTERNS) out = out.replace(re, to);
    return out;
}
