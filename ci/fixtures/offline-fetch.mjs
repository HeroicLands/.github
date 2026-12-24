/* SPDX-License-Identifier: GPL-3.0-or-later */
// Preloaded with `node --import` into the publisher under test. Every fetch
// answers 404 without touching the network, so a dry run finds the CDN empty,
// and each request is reported on stderr for the test to check.
globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    process.stderr.write(`offline-fetch ${init.method ?? "GET"} ${url}\n`);
    return new Response(null, { status: 404 });
};
