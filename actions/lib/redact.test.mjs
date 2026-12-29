/*
 * This file is part of HeroicLands.
 * Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { REDACTED, redact, secretValues } from "./redact.mjs";

test("credential-shaped text is redacted and the rest is kept", () => {
    const cases = [
        ["using ghp_" + "a".repeat(36), `using ${REDACTED}`],
        ["github_pat_" + "B".repeat(40), REDACTED],
        ["npm_" + "c".repeat(36), REDACTED],
        ["glpat-" + "d".repeat(20), REDACTED],
        ["key AKIA" + "E".repeat(16) + " end", `key ${REDACTED} end`],
        ["Authorization: Bearer abc.def.ghi", `Authorization: Bearer ${REDACTED}`],
        ["authorization=token 0123456789abcdef", `authorization=token ${REDACTED}`],
        ["curl -H 'Bearer abcdefghijkl'", `curl -H 'Bearer ${REDACTED}'`],
        [
            "https://bot:s3cretpass@git.example.org/x.git",
            `https://bot:${REDACTED}@git.example.org/x.git`,
        ],
        ["GITEA_TOKEN=0123456789abcdef0123456789abcdef01234567", `GITEA_TOKEN=${REDACTED}`],
        ['"password": "hunter22"', `"password": "${REDACTED}"`],
        ["api_key: zzzzzzzz", `api_key: ${REDACTED}`],
        [
            "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\nBBBB\n-----END OPENSSH PRIVATE KEY-----\nafter",
            `${REDACTED}\nafter`,
        ],
    ];
    for (const [input, expected] of cases) assert.equal(redact(input), expected, input);
});

test("a commit SHA, an ordinary word and a short value are not redacted", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    for (const text of [
        `commit ${sha}`,
        "tokens counted: 5",
        "password_length=12",
        "the token was refused",
    ]) {
        assert.equal(redact(text), text);
    }
});

test("the values of credential variables are redacted wherever they appear", () => {
    const values = secretValues({
        RELEASE_BOT_TOKEN: "0123456789abcdef0123456789abcdef01234567",
        NPM_PASSWORD: "plainpassword",
        SHORT_TOKEN: "abc",
        PATH: "/usr/bin:/bin",
        HOME: "/home/runner",
    });
    assert.deepEqual(values, ["0123456789abcdef0123456789abcdef01234567", "plainpassword"]);
    assert.equal(
        redact("x 0123456789abcdef0123456789abcdef01234567 y plainpassword z", values),
        `x ${REDACTED} y ${REDACTED} z`,
    );
});
