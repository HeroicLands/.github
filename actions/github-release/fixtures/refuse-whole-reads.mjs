/*
 * Copyright (c) 2026 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Test preload: a process that reads a file larger than one mebibyte in a
 * single call fails at once, so a test proves an action streams its files.
 */

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const LIMIT = 1024 * 1024;

function refuse(path) {
    if (typeof path === "string" && fs.statSync(path).size > LIMIT) {
        throw new Error(`whole-file read of ${path}`);
    }
}

const readFileSync = fs.readFileSync;
fs.readFileSync = (path, ...rest) => {
    refuse(path);
    return readFileSync(path, ...rest);
};
const readFile = fs.promises.readFile;
fs.promises.readFile = async (path, ...rest) => {
    refuse(path);
    return readFile(path, ...rest);
};
syncBuiltinESMExports();
