/*
 * This file is part of the Song of Heroic Lands (SoHL) system for Foundry VTT.
 * Copyright (c) 2024-2026 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 *
 * This work is licensed under the GNU General Public License v3.0 (GPLv3).
 * You may copy, modify, and distribute it under the terms of that license.
 *
 * For full terms, see the LICENSE.md file in the project root or visit:
 * https://www.gnu.org/licenses/gpl-3.0.html
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Trusted publisher: built-in Node modules only; artifact files remain data.
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import tls from "node:tls";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isEntryPoint } from "../lib/entry.mjs";

export const RECEIPT = ".preview-publication.json";
export const DESTINATION = "preview-publish@192.168.40.15";
const SHA = /^[a-f0-9]{40}$/;
const HASH = /^[a-f0-9]{64}$/;
// The preview site and CDN origins; `package-build site build --root preview.pupluppy.internal` forms both.
export const PREVIEW_SITE_ORIGIN = "https://www.preview.pupluppy.internal";
export const PREVIEW_ASSETS_ORIGIN = "https://cdn.preview.pupluppy.internal";
// Older names for the same preview trees. A receipt already on the host may name them.
const LEGACY_SITE_ORIGIN = "https://www.internal.heroiclands.org";
const LEGACY_ASSETS_ORIGIN = "https://cdn.internal.heroiclands.org";
// The private root that signs the preview certificates, pinned by its SHA-256 fingerprint.
export const PREVIEW_ROOT_FINGERPRINT =
    "C7:B2:27:D9:EC:03:B4:45:51:D2:90:93:BE:28:1E:B9:57:99:DD:B2:4D:5C:81:CB:D8:B2:C0:B5:2A:A6:F0:CE";
const PREVIEW_ROOT_FILE = fileURLToPath(new URL("pupluppy-root.crt", import.meta.url));

/** The pinned preview root as one PEM block; throws when the file does not match the pin. */
export function previewRootCertificate(file = PREVIEW_ROOT_FILE) {
    const pem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n?/.exec(
        readFileSync(file, "utf8"),
    )?.[0];
    if (!pem || new X509Certificate(pem).fingerprint256 !== PREVIEW_ROOT_FINGERPRINT)
        throw new Error("preview root certificate does not match its pinned fingerprint");
    return pem;
}

/**
 * Add the preview root to this process's default trust store, beside the
 * public roots, so the built-in fetch verifies the preview origins.
 */
export function trustPreviewRoot() {
    if (typeof tls.setDefaultCACertificates !== "function")
        throw new Error("trusting the preview root needs Node 24.5 or later");
    const pem = previewRootCertificate().trim();
    const current = tls.getCACertificates("default");
    if (!current.some((certificate) => certificate.trim() === pem))
        tls.setDefaultCACertificates([...current, pem]);
}
const timestamp = (value) =>
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value));
const sha256 = (body) => createHash("sha256").update(body).digest("hex");
export function packageName(value) {
    if (typeof value !== "string" || !/^[a-z][a-z0-9]{0,63}$/.test(value))
        throw new Error("invalid package prefix");
    return value;
}
export function repositoryName(value) {
    if (typeof value !== "string" || !/^HeroicLands\/[A-Za-z0-9_.-]+$/.test(value))
        throw new Error("invalid source repository");
    if ([".", ".."].includes(value.split("/")[1])) throw new Error("invalid source repository");
    return value;
}
export function safeKey(key) {
    if (
        typeof key !== "string" ||
        key.length > 1024 ||
        !/^[A-Za-z0-9_./-]+$/.test(key) ||
        key.split("/").some((x) => !x || x === "." || x === "..")
    )
        throw new Error("unsafe relative file key");
    return key;
}
export async function regularFiles(root) {
    const files = [];
    async function walk(dir, prefix = "") {
        const stat = await fs.lstat(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o7000) !== 0)
            throw new Error("artifact root must be a real directory");
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
            const key = safeKey(prefix + entry.name),
                full = path.join(dir, entry.name),
                st = await fs.lstat(full);
            if (
                (st.mode & 0o7000) !== 0 ||
                st.isSymbolicLink() ||
                (!st.isDirectory() && !st.isFile()) ||
                (st.isFile() && st.nlink !== 1)
            )
                throw new Error("artifact contains a link or special file");
            if (st.isDirectory()) await walk(full, key + "/");
            else files.push(key);
        }
    }
    await walk(root);
    return files.sort();
}

const cancelled = () => new Error("publication cancelled");
function checkCancellation(signal) {
    if (signal?.aborted) throw cancelled();
}
export async function withPublicationSignals(task) {
    const controller = new AbortController();
    let received;
    const listeners = new Map(
        ["SIGINT", "SIGTERM"].map((name) => [
            name,
            () => {
                received ??= name;
                controller.abort();
            },
        ]),
    );
    for (const [name, listener] of listeners) process.on(name, listener);
    try {
        const result = await task(controller.signal);
        checkCancellation(controller.signal);
        return result;
    } catch (error) {
        if (received) {
            process.exitCode = received === "SIGINT" ? 130 : 143;
            throw cancelled();
        }
        throw error;
    } finally {
        for (const [name, listener] of listeners) process.off(name, listener);
    }
}
async function waitForProcessGroup(pid, milliseconds) {
    const deadline = Date.now() + milliseconds;
    while (Date.now() < deadline) {
        try {
            process.kill(-pid, 0);
        } catch (error) {
            if (error.code === "ESRCH") return true;
            return false;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
}
export function runQuiet(
    command,
    args,
    { env = process.env, stdio = "ignore", signal, cancellationGraceMs = 2000, cwd } = {},
) {
    checkCancellation(signal);
    return new Promise((resolve, reject) => {
        // Every local transfer owns a process group so cancellation also stops ssh.
        const child = spawn(command, args, { env, stdio, detached: true, cwd });
        let timer,
            wasCancelled = false,
            settled = false;
        const stop = () => {
            wasCancelled = true;
            try {
                process.kill(-child.pid, "SIGTERM");
            } catch {}
            timer ??= setTimeout(() => {
                try {
                    process.kill(-child.pid, "SIGKILL");
                } catch {}
            }, cancellationGraceMs);
        };
        const finish = async (error) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", stop);
            if (wasCancelled && child.pid) {
                if (!(await waitForProcessGroup(child.pid, cancellationGraceMs))) {
                    try {
                        process.kill(-child.pid, "SIGKILL");
                    } catch {}
                    await waitForProcessGroup(child.pid, 500);
                }
            }
            clearTimeout(timer);
            if (wasCancelled) reject(cancelled());
            else if (error) reject(error);
            else resolve();
        };
        signal?.addEventListener("abort", stop, { once: true });
        if (signal?.aborted) stop();
        child.once("error", () => finish(new Error("publication subprocess could not start")));
        // Wait for close, not merely exit: descendants may still hold process pipes.
        child.once("close", (code) =>
            finish(code === 0 ? null : new Error("publication subprocess failed")),
        );
    });
}
export async function currentMain(repository, token, { fetchImpl = fetch, signal } = {}) {
    if (!token) throw new Error("GITEA_TOKEN is required for current-main validation");
    let response;
    try {
        response = await fetchImpl(
            `https://git.pupluppy.org/api/v1/repos/${repository}/branches/main`,
            {
                headers: { Authorization: `token ${token}` },
                redirect: "error",
                signal:
                    signal ?
                        AbortSignal.any([signal, AbortSignal.timeout(30000)])
                    :   AbortSignal.timeout(30000),
            },
        );
    } catch {
        throw new Error("current-main lookup failed");
    }
    if (response.status !== 200) throw new Error("current-main lookup rejected");
    let result;
    try {
        result = await response.json();
    } catch {
        throw new Error("current-main lookup invalid");
    }
    if (!SHA.test(result?.commit?.id)) throw new Error("current-main response has no valid SHA");
    return result.commit.id;
}

export async function isCommitAncestor(
    repository,
    ancestor,
    descendant,
    token,
    { fetchImpl = fetch, signal } = {},
) {
    if (
        typeof ancestor !== "string" ||
        typeof descendant !== "string" ||
        !SHA.test(ancestor) ||
        !SHA.test(descendant)
    )
        throw new Error("invalid ancestry SHA");
    if (ancestor === descendant) return true;
    if (!token) throw new Error("GITEA_TOKEN is required for ancestry validation");
    // Gitea28.2 services/git/compare.go direct mode runs git log descendant..ancestor.
    // Zero reachable commits proves ancestry. Triple-dot empty comparisons
    // can also mean unrelated histories, so cannot provide this proof.
    let response;
    try {
        response = await fetchImpl(
            `https://git.pupluppy.org/api/v1/repos/${repository}/compare/${descendant}..${ancestor}?verification=false&files=false`,
            {
                headers: {
                    Authorization: `token ${token}`,
                    Accept: "application/json",
                },
                redirect: "error",
                signal:
                    signal ?
                        AbortSignal.any([signal, AbortSignal.timeout(30000)])
                    :   AbortSignal.timeout(30000),
            },
        );
    } catch {
        throw new Error("commit ancestry lookup failed");
    }
    if (
        response.status !== 200 ||
        response.redirected ||
        response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
            "application/json"
    )
        throw new Error("commit ancestry lookup rejected");
    const comparison = await boundedJson(response, 8 * 1024 * 1024, "commit ancestry");
    if (
        !comparison ||
        !Number.isSafeInteger(comparison.total_commits) ||
        comparison.total_commits < 0 ||
        !Array.isArray(comparison.commits) ||
        comparison.total_commits !== comparison.commits.length
    )
        throw new Error("commit ancestry response schema rejected");
    return comparison.total_commits === 0;
}

export async function runWithLock(lockPath, command, args, options = {}) {
    await prepareLock(lockPath);
    return runQuiet(
        "/usr/bin/flock",
        ["--exclusive", "--no-fork", lockPath, command, ...args],
        options,
    );
}

export async function prepareLock(lockPath) {
    const parent = path.dirname(lockPath);
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    for (const dir of [path.join(os.homedir(), ".cache"), path.dirname(parent), parent]) {
        const stat = await fs.lstat(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid())
            throw new Error("unsafe sender lock directory");
    }
    await fs.chmod(parent, 0o700);
    const handle = await fs.open(lockPath, "ax", 0o600).catch((error) => {
        if (error.code === "EEXIST") return null;
        throw error;
    });
    await handle?.close();
    const stat = await fs.lstat(lockPath);
    if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid()
    )
        throw new Error("unsafe sender lock file");
    await fs.chmod(lockPath, 0o600);
}

/**
 * The set file a website image tree carries at `cdn/<package>/<file>`: a plain
 * `.json` name with no path, other than `default.json`, which names the set the
 * Foundry package ships.
 */
export function setFileName(value) {
    if (
        typeof value !== "string" ||
        !/^[a-z0-9][a-z0-9_-]{0,63}\.json$/.test(value) ||
        value === "default.json"
    )
        throw new Error("CDN_SET must be a set file name such as alt-art.json, not default.json");
    return value;
}
/**
 * The trusted publication context. `cdnSet` comes from the workflow, never from
 * the artifact: a set file name publishes the package's CDN tree beside its
 * pages, and an empty value publishes pages alone and leaves the CDN untouched.
 */
export function contextFor({ package: pkg, sourceSha, mode, cdnSet }) {
    packageName(pkg);
    if (mode !== undefined) throw new Error("invalid publication mode");
    if (typeof sourceSha !== "string" || !SHA.test(sourceSha))
        throw new Error("invalid trusted publication context");
    return {
        package: pkg,
        sourceSha,
        mode: "main",
        baseUrl: `${PREVIEW_SITE_ORIGIN}/${pkg}/`,
        cdnSet:
            cdnSet === undefined || cdnSet === null || cdnSet === "" ? null : setFileName(cdnSet),
    };
}
function payloadKey(key, pkg, cdn) {
    safeKey(key);
    if (
        !(
            key === "site/_headers" ||
            key.startsWith(`site/${pkg}/`) ||
            (cdn && key.startsWith(`cdn/${pkg}/`))
        ) ||
        key.split("/").at(-1) === RECEIPT
    )
        throw new Error("invalid artifact file declaration");
    return key;
}
const isPicture = (key, pkg) => /^(icons|images)\//.test(key.slice(`cdn/${pkg}/`.length));
/**
 * Inventory already-built pages and, when the context names a set file, the
 * staged CDN tree. Builds nothing and retrieves nothing.
 */
export async function createManifest(root, context) {
    const trusted = contextFor(context);
    const { package: pkg, sourceSha, cdnSet } = trusted;
    const files = [];
    const trees = cdnSet ? ["site", "cdn"] : ["site"];
    for (const tree of trees) {
        for (const key of await regularFiles(path.join(root, tree))) {
            const fullKey = payloadKey(`${tree}/${key}`, pkg, cdnSet);
            const body = await fs.readFile(path.join(root, fullKey));
            files.push({ key: fullKey, bytes: body.length, sha256: sha256(body) });
        }
    }
    return {
        schemaVersion: 1,
        package: pkg,
        sourceSha,
        builtAt: context.builtAt ?? new Date().toISOString(),
        baseUrl: trusted.baseUrl,
        assetsOrigin: PREVIEW_ASSETS_ORIGIN,
        cdnSet,
        pageCount: files.filter(
            (file) => file.key.startsWith(`site/${pkg}/`) && /(^|\/)index.html$/.test(file.key),
        ).length,
        files,
    };
}
export async function validateArtifact(root, context) {
    const trusted = contextFor(context);
    const { package: pkg, sourceSha, cdnSet } = trusted;
    const files = await regularFiles(root);
    if (files.length > 100000 || !files.includes("publication.json"))
        throw new Error("invalid artifact inventory");
    const raw = await fs.readFile(path.join(root, "publication.json"));
    if (raw.length > 32 * 1024 * 1024) throw new Error("oversized publication manifest");
    let manifest;
    try {
        manifest = JSON.parse(raw);
    } catch {
        throw new Error("invalid publication manifest");
    }
    if (
        manifest.schemaVersion !== 1 ||
        manifest.package !== pkg ||
        manifest.sourceSha !== sourceSha ||
        !timestamp(manifest.builtAt) ||
        manifest.baseUrl !== trusted.baseUrl ||
        manifest.assetsOrigin !== PREVIEW_ASSETS_ORIGIN ||
        manifest.cdnSet !== cdnSet ||
        !Number.isSafeInteger(manifest.pageCount) ||
        manifest.pageCount < 0 ||
        !Array.isArray(manifest.files)
    )
        throw new Error("publication context mismatch");
    const declared = new Set();
    for (const file of manifest.files) {
        const key = payloadKey(file.key, pkg, cdnSet);
        if (
            declared.has(key) ||
            !Number.isSafeInteger(file.bytes) ||
            file.bytes < 0 ||
            !HASH.test(file.sha256)
        )
            throw new Error("invalid artifact file declaration");
        declared.add(key);
        const body = await fs.readFile(path.join(root, key));
        if (body.length !== file.bytes || sha256(body) !== file.sha256)
            throw new Error("artifact digest mismatch");
    }
    if (
        files.length !== declared.size + 1 ||
        files.some((key) => key !== "publication.json" && !declared.has(key))
    )
        throw new Error("undeclared artifact file");
    for (const key of ["site/_headers", `site/${pkg}/index.html`, `site/${pkg}/404.html`])
        if (!declared.has(key)) throw new Error("missing publication payload");
    // A CDN tree replaces the package's whole CDN path, so it must hold its set
    // file and at least one picture: an empty tree would erase the CDN.
    if (
        cdnSet &&
        (!declared.has(`cdn/${pkg}/${cdnSet}`) ||
            ![...declared].some((key) => key.startsWith(`cdn/${pkg}/`) && isPicture(key, pkg)))
    )
        throw new Error("missing CDN payload");
    if (
        files.filter((key) => key.startsWith(`site/${pkg}/`) && /(^|\/)index.html$/.test(key))
            .length !== manifest.pageCount
    )
        throw new Error("page count mismatch");
    const landing = await fs.readFile(path.join(root, `site/${pkg}/index.html`), "utf8");
    const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(landing);
    if (!main || !main[1].replace(/<!--[\s\S]*?-->/g, "").trim())
        throw new Error("empty homepage main");
    return manifest;
}
/**
 * The remote directory one transfer writes: `www/<package>/` or
 * `cdn/<package>/`, relative to the forced-rrsync root. Nothing else, the bare
 * `www/` and `cdn/` roots included, is ever a destination.
 */
export function transferTarget(kind, pkg) {
    packageName(pkg);
    const tree = { www: "www", receipt: "www", "cdn-add": "cdn", cdn: "cdn" }[kind];
    if (!tree) throw new Error("invalid transfer stage");
    const target = `${tree}/${pkg}/`;
    if (!/^(www|cdn)\/[a-z][a-z0-9]{0,63}\/$/.test(target))
        throw new Error("invalid transfer destination");
    return target;
}
/**
 * rsync arguments for one stage. `www` and `cdn` replace their package tree:
 * files the source lacks are deleted once the transfer completes. `cdn-add`
 * writes the CDN tree without deleting, so new pictures exist before the pages
 * that use them; `receipt` writes the completion receipt alone.
 */
export function transferArguments(kind, source, list, ssh, pkg) {
    const target = transferTarget(kind, pkg);
    const args = [
        "--recursive",
        "--times",
        "--perms",
        "--chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r",
        "--omit-dir-times",
        "--delay-updates",
        "--from0",
        `--files-from=${list}`,
        "-e",
        ssh,
    ];
    if (kind === "www") args.push("--delete-delay", `--exclude=/${RECEIPT}`);
    if (kind === "cdn") args.push("--delete-delay");
    args.push(source.endsWith("/") ? source : source + "/", `${DESTINATION}:${target}`);
    return args;
}
export async function assertPublicationEligible(
    sourceSha,
    { currentMain, readReceipt, isAncestor },
) {
    if (!SHA.test(sourceSha)) throw new Error("invalid candidate source SHA");
    const mainSha = await currentMain();
    if (!SHA.test(mainSha) || !(await isAncestor(sourceSha, mainSha)))
        throw new Error("candidate build is outside current main history");
    const receipt = await readReceipt();
    if (receipt && !(await isAncestor(receipt.sourceSha, sourceSha)))
        throw new Error("candidate build is older than or divergent from published receipt");
}
/**
 * Publish under one lock. With a CDN tree the order is: add the new pictures,
 * replace the pages, replace the CDN tree (deleting files the build did not
 * write), read the set file back, and only then write the completion receipt.
 */
export async function publishValidated(
    manifest,
    { withLock, currentMain, readReceipt, isAncestor, send, verifyCdn },
) {
    await withLock(async () => {
        const state = { currentMain, readReceipt, isAncestor };
        await assertPublicationEligible(manifest.sourceSha, state);
        if (manifest.cdnSet) await send("cdn-add");
        await send("www");
        if (manifest.cdnSet) {
            await send("cdn");
            await verifyCdn();
        }
        await send("receipt");
        const completed = await readReceipt();
        if (!completed || completed.sourceSha !== manifest.sourceSha)
            throw new Error("completion receipt is missing or names a different source SHA");
    });
}
export function receiptFor(manifest, publishedAt = new Date().toISOString()) {
    if (!timestamp(publishedAt)) throw new Error("invalid receipt timestamp");
    const { package: pkg, sourceSha, builtAt, baseUrl, assetsOrigin, pageCount } = manifest;
    return {
        schemaVersion: manifest.schemaVersion,
        package: pkg,
        sourceSha,
        builtAt,
        publishedAt,
        baseUrl,
        assetsOrigin,
        pageCount,
    };
}
async function boundedJson(response, maxBytes, label) {
    const chunks = [];
    let bytes = 0;
    try {
        for await (const chunk of response.body ?? []) {
            bytes += chunk.length;
            if (bytes > maxBytes) throw new Error("response too large");
            chunks.push(Buffer.from(chunk));
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        throw new Error(`${label} response is invalid or exceeds its size limit`);
    }
}
/** True when a published base URL names the expected one, through either host of the preview site. */
function sameSiteBase(published, expected) {
    if (published === expected) return true;
    const prefix = `${PREVIEW_SITE_ORIGIN}/`;
    return (
        typeof published === "string" &&
        expected.startsWith(prefix) &&
        published === `${LEGACY_SITE_ORIGIN}/${expected.slice(prefix.length)}`
    );
}
/** True when a published assets origin names the expected one, through either host of the preview CDN. */
function sameAssetsOrigin(published, expected) {
    return (
        published === expected ||
        (expected === PREVIEW_ASSETS_ORIGIN && published === LEGACY_ASSETS_ORIGIN)
    );
}
export async function readPublicationReceipt(manifest, { fetchImpl = fetch, signal } = {}) {
    if (fetchImpl === fetch) trustPreviewRoot();
    let response;
    try {
        response = await fetchImpl(manifest.baseUrl + RECEIPT, {
            redirect: "error",
            cache: "no-store",
            headers: { Accept: "application/json", "Cache-Control": "no-cache" },
            signal:
                signal ?
                    AbortSignal.any([signal, AbortSignal.timeout(30000)])
                :   AbortSignal.timeout(30000),
        });
    } catch {
        throw new Error("published receipt lookup failed");
    }
    if (response.redirected) throw new Error("published receipt redirect refused");
    if (response.status === 404) return null;
    if (
        response.status !== 200 ||
        response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
            "application/json"
    )
        throw new Error("published receipt lookup rejected");
    const receipt = await boundedJson(response, 16 * 1024, "published receipt");
    if (
        !receipt ||
        receipt.schemaVersion !== 1 ||
        receipt.package !== manifest.package ||
        !SHA.test(receipt.sourceSha) ||
        !timestamp(receipt.builtAt) ||
        !timestamp(receipt.publishedAt) ||
        !sameSiteBase(receipt.baseUrl, manifest.baseUrl) ||
        !sameAssetsOrigin(receipt.assetsOrigin, manifest.assetsOrigin) ||
        !Number.isSafeInteger(receipt.pageCount) ||
        receipt.pageCount < 0 ||
        Object.keys(receipt).some(
            (key) =>
                ![
                    "schemaVersion",
                    "package",
                    "sourceSha",
                    "builtAt",
                    "publishedAt",
                    "baseUrl",
                    "assetsOrigin",
                    "pageCount",
                ].includes(key),
        )
    )
        throw new Error("published receipt schema rejected");
    return receipt;
}
/** Read the published set file back over HTTPS and check it against the manifest. */
export async function verifyPublishedCdn(manifest, { fetchImpl = fetch, signal } = {}) {
    if (fetchImpl === fetch) trustPreviewRoot();
    const key = `cdn/${manifest.package}/${manifest.cdnSet}`;
    const declared = manifest.files.find((file) => file.key === key);
    if (!declared) throw new Error("the manifest declares no CDN set file");
    let response;
    try {
        response = await fetchImpl(
            `${PREVIEW_ASSETS_ORIGIN}/${manifest.package}/${manifest.cdnSet}`,
            {
                redirect: "error",
                cache: "no-store",
                headers: { "Cache-Control": "no-cache" },
                signal: withTimeout(signal, 30000),
            },
        );
    } catch {
        throw new Error("published CDN set lookup failed");
    }
    if (response.redirected || response.status !== 200)
        throw new Error("published CDN set is missing");
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length !== declared.bytes || sha256(body) !== declared.sha256)
        throw new Error("published CDN set does not match the publication");
}
const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
export async function withSshIdentity(key, task) {
    if (!key?.trim())
        throw new Error("PREVIEW_SSH_PRIVATE_KEY is required for internal publication");
    const parent = path.join(os.homedir(), ".cache/heroiclands/preview-publish");
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    for (const directory of [path.join(os.homedir(), ".cache"), path.dirname(parent), parent]) {
        const stat = await fs.lstat(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid())
            throw new Error("unsafe SSH identity directory");
    }
    await fs.chmod(parent, 0o700);
    const temp = await fs.mkdtemp(path.join(parent, "identity-"));
    try {
        await fs.chmod(temp, 0o700);
        const identity = path.join(temp, "identity"),
            known = path.join(temp, "known_hosts");
        await fs.writeFile(identity, key, { mode: 0o600 });
        await fs.copyFile(fileURLToPath(new URL("./known_hosts", import.meta.url)), known);
        await fs.chmod(known, 0o600);
        const ssh = [
            "/usr/bin/ssh",
            "-F",
            "/dev/null",
            "-o",
            "GlobalKnownHostsFile=/dev/null",
            "-p",
            "22",
            "-i",
            identity,
            "-o",
            `UserKnownHostsFile=${known}`,
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "BatchMode=yes",
            "-o",
            "PasswordAuthentication=no",
            "-o",
            "ConnectTimeout=30",
        ]
            .map(shellQuote)
            .join(" ");
        return await task({
            temp,
            ssh,
            childEnv: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
        });
    } finally {
        await fs.rm(temp, { recursive: true, force: true });
    }
}
export async function sendPublication(
    root,
    manifest,
    repository,
    signal,
    { env = process.env, fetchImpl = fetch, run = runQuiet } = {},
) {
    if (manifest.schemaVersion !== 1) throw new Error("PR publication is not enabled");
    const token = env.GITEA_TOKEN;
    if (!token) throw new Error("GITEA_TOKEN is required for current-main validation");
    await withSshIdentity(env.PREVIEW_SSH_PRIVATE_KEY, async ({ temp, ssh, childEnv }) => {
        await publishValidated(manifest, {
            withLock: async (fn) => fn(),
            currentMain: () => currentMain(repository, token, { fetchImpl, signal }),
            readReceipt: () => readPublicationReceipt(manifest, { fetchImpl, signal }),
            verifyCdn: () => verifyPublishedCdn(manifest, { fetchImpl, signal }),
            isAncestor: (ancestor, descendant) =>
                isCommitAncestor(repository, ancestor, descendant, token, {
                    fetchImpl,
                    signal,
                }),
            send: async (kind) => {
                checkCancellation(signal);
                const tree =
                    kind === "www" ? "site"
                    : kind === "receipt" ? null
                    : "cdn";
                const source =
                    tree ? path.join(root, tree, manifest.package) : path.join(temp, "receipt");
                if (kind === "receipt") {
                    await fs.mkdir(source);
                    await fs.writeFile(
                        path.join(source, RECEIPT),
                        JSON.stringify(receiptFor(manifest)) + "\n",
                        { mode: 0o644 },
                    );
                }
                const files = await regularFiles(source),
                    list = path.join(temp, `${kind}.list`);
                // A replacing transfer deletes what its source lacks, so its
                // source must still hold the payload the manifest declared.
                const declared = manifest.files
                    .map((file) => file.key)
                    .filter((key) => tree && key.startsWith(`${tree}/${manifest.package}/`))
                    .map((key) => key.slice(`${tree}/${manifest.package}/`.length))
                    .sort();
                if (tree && JSON.stringify(files) !== JSON.stringify(declared))
                    throw new Error(`the ${kind} source differs from the manifest`);
                // Parent directories enable recursive deletion with --files-from.
                const parents = new Set(tree ? ["."] : []);
                if (tree)
                    for (const file of files) {
                        let parent = path.posix.dirname(file);
                        while (parent !== ".") {
                            parents.add(parent + "/");
                            parent = path.posix.dirname(parent);
                        }
                    }
                await fs.writeFile(list, [...parents, ...files].join("\0") + "\0", {
                    mode: 0o600,
                });
                await run(
                    "/usr/bin/rsync",
                    transferArguments(kind, source, list, ssh, manifest.package),
                    {
                        env: childEnv,
                        signal,
                    },
                );
            },
        });
    });
}
/**
 * The package-build the release CDN adapter runs. `actions/cdn-publisher` pins it
 * with a lockfile, and the workflow installs it with install scripts disabled.
 */
export const PUBLISHER = fileURLToPath(
    new URL(
        "../cdn-publisher/node_modules/@heroiclands/package-build/bin/package-build.mjs",
        import.meta.url,
    ),
);
/** The pinned package-build's configuration loader, which names the content package. */
export const PACK_CONFIG = fileURLToPath(
    new URL(
        "../cdn-publisher/node_modules/@heroiclands/package-build/engine/pack-config.mjs",
        import.meta.url,
    ),
);
const GITHUB_API = "https://api.github.com";
const USER_AGENT = "heroiclands-cdn-publisher";
// package-build loads code from an `.mjs` configuration and settings from the
// environment files, so a release tree carrying any of them is refused.
const CODE_BEARING_RELEASE_FILES = ["package-build.config.mjs", ".env", ".env.local"];
const YAML_CONFIGS = ["package-build.config.yaml", "package-build.config.yml"];
const MAX_CHECKSUM_FILE_BYTES = 4096;
const MAX_RELEASE_JSON_BYTES = 4 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const withTimeout = (signal, milliseconds) =>
    signal ?
        AbortSignal.any([signal, AbortSignal.timeout(milliseconds)])
    :   AbortSignal.timeout(milliseconds);
const exists = (file) =>
    fs.lstat(file).then(
        () => true,
        () => false,
    );

/** The release tag the operator selected, `v<version>`. */
export function releaseTag(value) {
    if (typeof value !== "string" || !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value))
        throw new Error("RELEASE_TAG must be a release tag such as v1.2.3");
    return value;
}

/** The website ZIP's SHA-256 the operator pasted, as 64 lowercase hex digits. */
export function releaseChecksum(value) {
    const checksum = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!HASH.test(checksum))
        throw new Error("RELEASE_CHECKSUM must be the website ZIP's 64-digit SHA-256");
    return checksum;
}

/**
 * The GitHub mirror of the forge repository the run belongs to. The workflow
 * sets `RELEASE_REPOSITORY` from the runner's own `github.repository`, never
 * from an input, and the mirror on GitHub carries the same full name.
 */
export function releaseRepository(value) {
    try {
        repositoryName(value);
    } catch {
        throw new Error(
            "RELEASE_REPOSITORY must be the forge repository HeroicLands/<name>, which names its GitHub mirror",
        );
    }
    const [owner, repo] = value.split("/");
    return { owner, repo };
}

/**
 * Read a release checkout as data: its version and its YAML configuration. The
 * tree's `package.json` must name the trusted GitHub mirror `repository`, and
 * the tree must hold exactly one YAML configuration and no file that makes
 * package-build load code or settings from it.
 */
export async function readReleaseTree(root, tag, repository) {
    const { owner, repo } = releaseRepository(repository);
    const stat = await fs.lstat(root).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink())
        throw new Error("the release tree must be a real directory");
    for (const name of CODE_BEARING_RELEASE_FILES)
        if (await exists(path.join(root, name)))
            throw new Error(`the release tree carries ${name}, which the CDN publisher refuses`);
    const configs = [];
    for (const name of YAML_CONFIGS) {
        const config = await fs.lstat(path.join(root, name)).catch(() => null);
        if (!config) continue;
        if (!config.isFile()) throw new Error(`${name} in the release tree is not a regular file`);
        configs.push(name);
    }
    if (configs.length === 0) throw new Error("the release tree has no package-build.config.yaml");
    if (configs.length > 1)
        throw new Error(`the release tree carries both ${configs.join(" and ")}`);
    let pkg;
    try {
        pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
    } catch {
        throw new Error("the release tree has no readable package.json");
    }
    const raw = typeof pkg?.repository === "string" ? pkg.repository : pkg?.repository?.url;
    const url = String(raw ?? "")
        .trim()
        .replace(/^git\+/, "")
        .replace(/\.git$/, "")
        .replace(/\/+$/, "");
    const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(url);
    if (!match || [match[1], match[2]].some((part) => part === "." || part === ".."))
        throw new Error("package.json repository.url must be https://github.com/<owner>/<repo>");
    // GitHub matches owner and repository names without regard to case.
    if (`${match[1]}/${match[2]}`.toLowerCase() !== `${owner}/${repo}`.toLowerCase())
        throw new Error(
            `the release tree's package.json names ${match[1]}/${match[2]}, not the GitHub mirror ${owner}/${repo}`,
        );
    if (typeof pkg.version !== "string" || `v${pkg.version}` !== tag)
        throw new Error(`the release tree's package.json version is not ${tag}`);
    return {
        owner,
        repo,
        version: pkg.version,
        config: path.resolve(root, configs[0]),
    };
}

/**
 * The content package a release tree's YAML configuration declares, read by the
 * pinned package-build's own loader so it is the name the publisher uses. The
 * loader runs in a child process with no credential in its environment.
 */
export async function releaseContentPackage(root, config, { signal } = {}) {
    if (!(await exists(PACK_CONFIG)))
        throw new Error(
            "the pinned publisher is not installed: run npm ci --ignore-scripts --prefix actions/cdn-publisher",
        );
    const script =
        "const { loadPackConfig } = await import(process.argv[1]);" +
        'process.stdout.write(String(loadPackConfig().contentPackage ?? ""));';
    const stdout = await new Promise((resolve, reject) => {
        execFile(
            process.execPath,
            ["--input-type=module", "-e", script, pathToFileURL(PACK_CONFIG).href],
            {
                cwd: path.resolve(root),
                env: {
                    PATH: process.env.PATH,
                    LANG: "C.UTF-8",
                    PACKAGE_BUILD_CONFIG: config,
                },
                timeout: 60000,
                maxBuffer: 64 * 1024,
                signal,
            },
            (error, out) =>
                error ?
                    reject(
                        new Error("the release tree's package-build configuration cannot be read"),
                    )
                :   resolve(out),
        );
    });
    if (!/^[a-z0-9][a-z0-9-]*$/.test(stdout))
        throw new Error("the release tree's contentPackage is not a package name");
    return stdout;
}

/**
 * Everything the CDN commands establish before they touch the network or a
 * credential: the release tag, the pasted checksum, the trusted GitHub mirror,
 * and the exact website ZIP basename, `<contentPackage>-website-<version>.zip`.
 */
export async function releaseWebsite({ root, env, signal }) {
    const tag = releaseTag(env.RELEASE_TAG);
    const checksum = releaseChecksum(env.RELEASE_CHECKSUM);
    const tree = await readReleaseTree(root, tag, env.RELEASE_REPOSITORY);
    const contentPackage = await releaseContentPackage(root, tree.config, {
        signal,
    });
    return {
        tag,
        checksum,
        owner: tree.owner,
        repo: tree.repo,
        version: tree.version,
        zipName: `${contentPackage}-website-${tree.version}.zip`,
    };
}

/** Check a `.sha256` file's text: one `<hash>  <name>` line recording `checksum`. */
export function checkChecksumFile(text, name, checksum, label = "RELEASE_CHECKSUM") {
    if (
        !/^[0-9a-f]{64} {2}[^\n]+\n$/.test(text) ||
        text.slice(66, -1) !== name ||
        text.slice(0, 64) !== checksum
    )
        throw new Error(`${name}.sha256 does not record ${label} for ${name}`);
}

function githubHeaders(token, accept) {
    const headers = {
        Accept: accept,
        "User-Agent": USER_AGENT,
        "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
}

/** Stream one release asset into `file`, hashing it; the GitHub token goes only to the API. */
async function downloadAsset({ owner, repo, asset, file, token, fetchImpl, signal }) {
    const apiUrl = `${GITHUB_API}/repos/${owner}/${repo}/releases/assets/${asset.id}`;
    const timeout = withTimeout(signal, DOWNLOAD_TIMEOUT_MS);
    let response = await fetchImpl(apiUrl, {
        headers: githubHeaders(token, "application/octet-stream"),
        redirect: "manual",
        signal: timeout,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
        let location;
        try {
            location = new URL(response.headers.get("location") ?? "", apiUrl);
        } catch {
            throw new Error(`${asset.name} download redirects to an invalid address`);
        }
        if (location.protocol !== "https:")
            throw new Error(`${asset.name} download redirects away from HTTPS`);
        await response.body?.cancel();
        response = await fetchImpl(location.href, {
            headers: { Accept: "application/octet-stream", "User-Agent": USER_AGENT },
            redirect: "follow",
            signal: timeout,
        });
    }
    if (response.status !== 200)
        throw new Error(`${asset.name} download failed with HTTP ${response.status}`);
    const hash = createHash("sha256");
    let bytes = 0;
    const handle = await fs.open(file, "wx", 0o644);
    try {
        for await (const chunk of response.body ?? []) {
            bytes += chunk.length;
            if (bytes > asset.size)
                throw new Error(`${asset.name} is larger than the release records`);
            hash.update(chunk);
            await handle.write(chunk);
        }
    } finally {
        await handle.close();
    }
    if (bytes !== asset.size) throw new Error(`${asset.name} is not the size the release records`);
    return hash.digest("hex");
}

/**
 * Download a release's website image ZIP and its `.sha256` from GitHub into the
 * empty directory `out`. The release is the one GitHub holds for `RELEASE_TAG`
 * in the trusted mirror, and both assets must be attached to that release under
 * the exact names the package requires. The ZIP must hash to
 * `RELEASE_CHECKSUM`, and the `.sha256` file must record the same hash and the
 * same name. Nothing in the release tree runs.
 */
export async function fetchWebsiteRelease({
    root = "release",
    out = "website-release",
    env = process.env,
    fetchImpl = fetch,
    signal,
} = {}) {
    const { tag, checksum, owner, repo, zipName } = await releaseWebsite({
        root,
        env,
        signal,
    });
    const token = env.PACKAGE_BUILD_GITHUB_API_TOKEN?.trim() ?? "";
    let response;
    try {
        response = await fetchImpl(
            `${GITHUB_API}/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`,
            {
                headers: githubHeaders(token, "application/vnd.github+json"),
                redirect: "error",
                signal: withTimeout(signal, 30000),
            },
        );
    } catch {
        throw new Error(`the GitHub release lookup for ${tag} failed`);
    }
    if (response.status !== 200)
        throw new Error(
            `GitHub has no release ${tag} for ${owner}/${repo} (HTTP ${response.status})`,
        );
    const release = await boundedJson(response, MAX_RELEASE_JSON_BYTES, "GitHub release");
    const api = `${GITHUB_API}/repos/${owner}/${repo}`;
    // GitHub answers with its own capitalization of the owner and repository.
    const same = (actual, expected) =>
        typeof actual === "string" && actual.toLowerCase() === expected.toLowerCase();
    if (
        release?.tag_name !== tag ||
        release.draft !== false ||
        !Array.isArray(release.assets) ||
        !Number.isSafeInteger(release.id) ||
        !same(release.url, `${api}/releases/${release.id}`)
    )
        throw new Error(`${tag} is not a published GitHub release of ${owner}/${repo}`);
    const named = (name) => {
        const found = release.assets.filter((asset) => asset?.name === name);
        if (found.length !== 1) throw new Error(`${tag} on ${owner}/${repo} has no ${name}`);
        return found[0];
    };
    const zip = named(zipName);
    const sum = named(`${zipName}.sha256`);
    for (const asset of [zip, sum])
        if (
            asset.state !== "uploaded" ||
            !Number.isSafeInteger(asset.id) ||
            !Number.isSafeInteger(asset.size) ||
            asset.size <= 0 ||
            !same(asset.url, `${api}/releases/assets/${asset.id}`) ||
            !same(
                asset.browser_download_url,
                `https://github.com/${owner}/${repo}/releases/download/${tag}/${asset.name}`,
            )
        )
            throw new Error(`${asset.name} is not a complete asset of ${owner}/${repo} ${tag}`);
    if (sum.size > MAX_CHECKSUM_FILE_BYTES) throw new Error(`${sum.name} is too large`);
    await fs.mkdir(out, { recursive: true, mode: 0o755 });
    if ((await fs.readdir(out)).length > 0)
        throw new Error("the website download directory must be empty");
    const download = (asset) =>
        downloadAsset({
            owner,
            repo,
            asset,
            file: path.join(out, asset.name),
            token,
            fetchImpl,
            signal,
        });
    await download(sum);
    checkChecksumFile(await fs.readFile(path.join(out, sum.name), "utf8"), zip.name, checksum);
    if ((await download(zip)) !== checksum)
        throw new Error(`${zip.name} does not match RELEASE_CHECKSUM`);
    console.log(`Verified ${zip.name} from ${owner}/${repo} ${tag} against RELEASE_CHECKSUM.`);
    return path.join(out, zip.name);
}

/**
 * The downloaded website ZIP, checked again against `RELEASE_CHECKSUM` before
 * any CDN credential reaches the publisher. `dir` holds `zipName` and its
 * `.sha256` and nothing else.
 */
export async function verifiedWebsiteZip(dir, checksum, zipName, label = "RELEASE_CHECKSUM") {
    const entries = await fs.readdir(dir).catch(() => {
        throw new Error("the website download directory is missing");
    });
    if (
        entries.length !== 2 ||
        !entries.includes(zipName) ||
        !entries.includes(`${zipName}.sha256`)
    )
        throw new Error(`the website download directory must hold ${zipName} and its .sha256`);
    const zip = path.resolve(dir, zipName);
    for (const file of [zip, `${zip}.sha256`]) {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.nlink !== 1)
            throw new Error(`${path.basename(file)} is not a regular file`);
    }
    checkChecksumFile(await fs.readFile(`${zip}.sha256`, "utf8"), zipName, checksum, label);
    const hash = createHash("sha256");
    for await (const chunk of (await fs.open(zip)).createReadStream()) hash.update(chunk);
    if (hash.digest("hex") !== checksum) throw new Error(`${zipName} does not match ${label}`);
    return zip;
}

/** The largest website ZIP the staging step reads, and the most its pictures may expand to. */
const MAX_WEBSITE_ZIP_BYTES = 1024 * 1024 * 1024;
const MAX_WEBSITE_TREE_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_WEBSITE_MEMBERS = 100000;
const WEBSITE_MANIFEST = "website-images.json";
// A picture root, then names that do not start with a dot.
const WEBSITE_MEMBER = /^(icons|images)(\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)+$/;

/**
 * Read a ZIP held in memory into a map of member name to bytes, in central
 * directory order. Accepts stored and deflated members only, and refuses
 * ZIP64, encryption, multiple disks, duplicate names, directory entries and
 * any member whose size or CRC differs from its central record.
 */
export function readZip(buffer) {
    const fail = (why) => {
        throw new Error(`the website ZIP ${why}`);
    };
    if (buffer.length < 22) fail("is too short");
    let end = -1;
    for (let at = buffer.length - 22; at >= Math.max(0, buffer.length - 22 - 0xffff); at--)
        if (buffer.readUInt32LE(at) === 0x06054b50) {
            end = at;
            break;
        }
    if (end < 0) fail("has no end of central directory record");
    const count = buffer.readUInt16LE(end + 10),
        size = buffer.readUInt32LE(end + 12),
        offset = buffer.readUInt32LE(end + 16);
    if (
        buffer.readUInt16LE(end + 4) !== 0 ||
        buffer.readUInt16LE(end + 6) !== 0 ||
        buffer.readUInt16LE(end + 8) !== count ||
        count === 0xffff ||
        size === 0xffffffff ||
        offset === 0xffffffff ||
        offset + size > end
    )
        fail("uses a layout the staging step does not read");
    if (count > MAX_WEBSITE_MEMBERS) fail("holds too many members");
    const members = new Map();
    let at = offset,
        expanded = 0;
    for (let index = 0; index < count; index++) {
        if (at + 46 > offset + size || buffer.readUInt32LE(at) !== 0x02014b50)
            fail("has a damaged central directory");
        const flags = buffer.readUInt16LE(at + 8),
            method = buffer.readUInt16LE(at + 10),
            crc = buffer.readUInt32LE(at + 16),
            packed = buffer.readUInt32LE(at + 20),
            unpacked = buffer.readUInt32LE(at + 24),
            nameLength = buffer.readUInt16LE(at + 28),
            local = buffer.readUInt32LE(at + 42);
        const name = buffer.toString("utf8", at + 46, at + 46 + nameLength);
        at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
        if (flags & 0x0001) fail(`encrypts ${name}`);
        if (method !== 0 && method !== 8) fail(`compresses ${name} with an unknown method`);
        if (name.endsWith("/") || members.has(name))
            fail(`repeats or holds a directory entry ${name}`);
        if (local + 30 > offset || buffer.readUInt32LE(local) !== 0x04034b50)
            fail(`has no local header for ${name}`);
        const start =
            local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
        if (start + packed > offset) fail(`has ${name} overlapping its central directory`);
        expanded += unpacked;
        if (expanded > MAX_WEBSITE_TREE_BYTES) fail("expands beyond its size limit");
        const raw = buffer.subarray(start, start + packed);
        let body;
        try {
            body =
                method === 0 ?
                    Buffer.from(raw)
                :   zlib.inflateRawSync(raw, { maxOutputLength: Math.max(unpacked, 1) });
        } catch {
            fail(`cannot expand ${name}`);
        }
        if (body.length !== unpacked || (method === 0 && packed !== unpacked))
            fail(`records the wrong size for ${name}`);
        if (zlib.crc32(body) >>> 0 !== crc) fail(`records the wrong CRC for ${name}`);
        members.set(name, body);
    }
    if (at !== offset + size) fail("has a damaged central directory");
    return members;
}

/**
 * Check the website ZIP's members against the `website-images.json` it carries
 * first: the package and version match, every picture is listed once with its
 * exact size and SHA-256, and the ZIP holds nothing the manifest does not list.
 */
export function websiteManifest(members, pkg, version) {
    const names = [...members.keys()];
    if (names[0] !== WEBSITE_MANIFEST)
        throw new Error(`the website ZIP does not start with ${WEBSITE_MANIFEST}`);
    let manifest;
    try {
        manifest = JSON.parse(members.get(WEBSITE_MANIFEST).toString("utf8"));
    } catch {
        throw new Error(`the website ZIP's ${WEBSITE_MANIFEST} is not JSON`);
    }
    if (
        manifest?.package !== pkg ||
        manifest.version !== version ||
        !Array.isArray(manifest.assets)
    )
        throw new Error(
            `the website ZIP's ${WEBSITE_MANIFEST} does not describe ${pkg} ${version}`,
        );
    const targets = new Set();
    for (const asset of manifest.assets) {
        const target = asset?.target;
        if (typeof target !== "string" || !WEBSITE_MEMBER.test(target) || targets.has(target))
            throw new Error(`the website ZIP lists an invalid picture path ${String(target)}`);
        safeKey(target);
        if (
            typeof asset.address !== "string" ||
            !asset.address ||
            typeof asset.shipped !== "boolean" ||
            !Number.isSafeInteger(asset.size) ||
            !HASH.test(asset.sha256)
        )
            throw new Error(`the website ZIP lists ${target} without its address, size or hash`);
        const body = members.get(target);
        if (!body) throw new Error(`the website ZIP lists ${target} but does not hold it`);
        if (body.length !== asset.size || sha256(body) !== asset.sha256)
            throw new Error(`the website ZIP's ${target} does not match its manifest`);
        targets.add(target);
    }
    if (targets.size === 0) throw new Error("the website ZIP holds no pictures");
    if (names.length !== targets.size + 1)
        throw new Error("the website ZIP holds a member its manifest does not list");
    return manifest;
}

/**
 * The set file for the staged tree: every picture the Foundry package leaves
 * out, addressed on the preview CDN. Its shape is the one `package-build cdn
 * publish` writes.
 */
export function websiteSet(manifest, pkg, name) {
    const set = {
        name,
        package: pkg,
        assets: manifest.assets
            .filter((asset) => !asset.shipped)
            .map((asset) => ({
                address: asset.address,
                source: `${PREVIEW_ASSETS_ORIGIN}/${pkg}/${asset.target}`,
                target: asset.target,
                size: asset.size,
            }))
            .sort((a, b) => (a.target < b.target ? -1 : 1)),
    };
    return Buffer.from(`${JSON.stringify(set, null, 4)}\n`, "utf8");
}

/**
 * Stage the package's CDN tree under `<root>/cdn/<package>/` from the website
 * image ZIP the build job wrote. `website` holds exactly
 * `<package>-website-<version>.zip` and its `.sha256`; the ZIP must hash to
 * `checksum`, the value the build job reported. The members are written as the
 * ZIP names them, then the set file `cdnSet` with display name `setName`. Uses
 * no credential.
 */
export async function stageWebsite(root, website, { package: pkg, cdnSet, checksum, setName }) {
    packageName(pkg);
    setFileName(cdnSet);
    const expected = typeof checksum === "string" ? checksum.trim().toLowerCase() : "";
    if (!HASH.test(expected))
        throw new Error("WEBSITE_CHECKSUM must be the website ZIP's 64-digit SHA-256");
    if (
        typeof setName !== "string" ||
        !setName.trim() ||
        setName.length > 200 ||
        /[\u0000-\u001f]/.test(setName)
    )
        throw new Error("CDN_SET_NAME must be the set's display name");
    const entries = await fs.readdir(website).catch(() => {
        throw new Error("the website image directory is missing");
    });
    const zips = entries.filter((name) => name.endsWith(".zip"));
    const match =
        zips.length === 1 &&
        new RegExp(`^${pkg}-website-(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)\\.zip$`).exec(zips[0]);
    if (!match)
        throw new Error(`the website image directory must hold one ${pkg}-website-<version>.zip`);
    const zip = await verifiedWebsiteZip(website, expected, zips[0], "WEBSITE_CHECKSUM");
    if ((await fs.stat(zip)).size > MAX_WEBSITE_ZIP_BYTES)
        throw new Error("the website ZIP is too large");
    const members = readZip(await fs.readFile(zip));
    const manifest = websiteManifest(members, pkg, match[1]);
    const cdn = path.join(root, "cdn");
    if (await exists(cdn)) throw new Error("the publication already holds a cdn tree");
    const base = path.join(cdn, pkg);
    for (const asset of manifest.assets) {
        const file = path.join(base, ...asset.target.split("/"));
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
        await fs.writeFile(file, members.get(asset.target), { flag: "wx", mode: 0o644 });
    }
    await fs.writeFile(path.join(base, cdnSet), websiteSet(manifest, pkg, setName.trim()), {
        flag: "wx",
        mode: 0o644,
    });
    console.log(`Staged ${manifest.assets.length} pictures and ${cdnSet} from ${zips[0]}.`);
    return manifest;
}

/**
 * Release CDN adapter: publish a verified release's website ZIP to the public
 * Cloudflare R2 bucket with the pinned publisher, run in the release tree. The
 * internal CDN is written only by the site publication, never here.
 */
export async function runCdn({
    env = process.env,
    run = runQuiet,
    signal,
    root = "release",
    website = "website-release",
    publisher = PUBLISHER,
} = {}) {
    if (!env.SET || !env.SET_NAME || !["true", "false"].includes(env.DRY_RUN || "false"))
        throw new Error("invalid manual CDN inputs");
    const { checksum, zipName } = await releaseWebsite({ root, env, signal });
    const zip = await verifiedWebsiteZip(website, checksum, zipName);
    const args = [
        publisher,
        "cdn",
        "publish",
        "--dest",
        "cloudflare",
        "--zip",
        zip,
        "--set",
        env.SET,
        "--name",
        env.SET_NAME,
    ];
    if (env.DRY_RUN === "true") args.push("--dry-run");
    const childEnv = { PATH: env.PATH, LANG: "C.UTF-8" };
    for (const key of ["CDN_ENDPOINT", "CDN_BUCKET", "CDN_ACCESS_KEY_ID", "CDN_SECRET_ACCESS_KEY"])
        if (env[key]) childEnv[key] = env[key];
    return run(process.execPath, args, {
        env: childEnv,
        cwd: path.resolve(root),
        stdio: "inherit",
        signal,
    });
}
async function main(signal) {
    const [command, root = "publication"] = process.argv.slice(2);
    if (command === "--help" || command === "-h") {
        console.log(`Usage: publish.mjs <command> [paths]

Commands:
  stage-website [artifact-root] [website-dir]
                                          Stage the CDN tree from a website ZIP
  manifest [artifact-root]                Create and validate a manifest
  validate [artifact-root]                Validate an artifact
  publish [artifact-root]                 Publish a main artifact under a lock
  locked [artifact-root]                  Publish a main artifact with the lock held
  cdn-fetch [release-root] [website-dir]  Download and verify a release's website ZIP
  cdn [release-root] [website-dir]        Publish the verified ZIP to Cloudflare

Artifact root defaults to publication. Artifacts require SOURCE_SHA and
PUBLICATION_PACKAGE. CDN_SET names the set file and adds the package's CDN
tree to the publication; empty, the publication holds pages alone and the CDN
is left untouched. Pages are not counted against any bound.

stage-website reads <website-dir>, default website, which holds the build's
<package>-website-<version>.zip and its .sha256. It requires
PUBLICATION_PACKAGE, CDN_SET, CDN_SET_NAME and WEBSITE_CHECKSUM, the ZIP's
SHA-256 the build job reported, and writes <artifact-root>/cdn/<package>/.

The release root is a checkout of the release tag and defaults to release; the
website directory defaults to website-release. Both CDN commands require
RELEASE_TAG, RELEASE_CHECKSUM (the website ZIP's SHA-256) and
RELEASE_REPOSITORY, the forge repository whose GitHub mirror holds the release.

Credentials by command:
  stage-website, manifest, validate: none.
  publish, locked: GITEA_TOKEN and PREVIEW_SSH_PRIVATE_KEY.
  cdn-fetch: optional PACKAGE_BUILD_GITHUB_API_TOKEN, read-only, sent only to
    https://api.github.com.
  cdn: CDN_ENDPOINT, CDN_BUCKET, CDN_ACCESS_KEY_ID and CDN_SECRET_ACCESS_KEY;
    a dry run needs none. SET and SET_NAME are required; DRY_RUN defaults to
    false.`);
        return;
    }
    if (command === "cdn-fetch" || command === "cdn") {
        const [releaseRoot = "release", website = "website-release"] = process.argv.slice(3);
        if (command === "cdn-fetch")
            return void (await fetchWebsiteRelease({
                root: releaseRoot,
                out: website,
                signal,
            }));
        return runCdn({ root: releaseRoot, website, signal });
    }
    if (command === "stage-website") {
        const [, website = "website"] = process.argv.slice(3);
        await stageWebsite(root, website, {
            package: process.env.PUBLICATION_PACKAGE,
            cdnSet: process.env.CDN_SET,
            checksum: process.env.WEBSITE_CHECKSUM,
            setName: process.env.CDN_SET_NAME,
        });
        return;
    }
    const context = {
        mode: process.env.PUBLICATION_MODE,
        package: process.env.PUBLICATION_PACKAGE,
        sourceSha: process.env.SOURCE_SHA,
        cdnSet: process.env.CDN_SET,
    };
    if (command === "manifest") {
        const manifest = await createManifest(root, context);
        await fs.writeFile(path.join(root, "publication.json"), JSON.stringify(manifest) + "\n");
        await validateArtifact(root, context);
        return;
    }
    const manifest = await validateArtifact(root, context);
    checkCancellation(signal);
    if (command === "validate") {
        console.log("Publication artifact validated");
        return;
    }
    const repository = repositoryName(process.env.SOURCE_REPOSITORY);
    if (!["publish", "locked"].includes(command)) throw new Error("invalid publisher command");
    if (command === "locked") {
        await sendPublication(root, manifest, repository, signal);
        return;
    }
    if (!process.env.PREVIEW_SSH_PRIVATE_KEY?.trim() || !process.env.GITEA_TOKEN)
        throw new Error("publication credentials are required");
    const lockPath = path.join(
        os.homedir(),
        ".cache/heroiclands/preview-publish",
        `${manifest.package}-main.lock`,
    );
    await runWithLock(
        lockPath,
        process.execPath,
        [fileURLToPath(import.meta.url), "locked", root],
        { stdio: "inherit", signal, cancellationGraceMs: 10000 },
    );
}
if (isEntryPoint(import.meta.url))
    withPublicationSignals(main).catch((error) => {
        console.error(error.message);
        process.exitCode ||= 1;
    });
