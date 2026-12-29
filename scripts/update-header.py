#!/usr/bin/env python3
# This file is part of HeroicLands.
# Copyright (c) 2026 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
# SPDX-License-Identifier: GPL-3.0-or-later
"""Give every source file in the HeroicLands repositories one identical header.

    python3 scripts/update-header.py [--year YYYY] [--write] [--check] [--repo PATH ...]

The canonical header has three lines, written in each file's own comment style:

    This file is part of HeroicLands.
    Copyright (c) 2024-2027 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
    SPDX-License-Identifier: GPL-3.0-or-later

The script runs on demand only. It normalizes a header that exists and adds one
where a source file has none. The default run changes nothing and prints counts
and example diffs. Python standard library only.
"""

from __future__ import annotations

import argparse
import datetime
import difflib
import os
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path
from typing import Callable, Optional

ROOT = Path("/Volumes/Data/src/HeroicLands")
SKIP_REPOS = {"earth-wordlists", "dnd5e-compat", "hl-harn.worktrees"}
MIN_YEAR = 2024
HOLDER = 'Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>'
DEFAULT_ID = "GPL-3.0-or-later"
OFL_ID = "OFL-1.1"
OFL_REPOS = {"fonts"}

JS_EXT = {".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".tsx", ".jsx"}
CSS_EXT = {".css", ".scss"}
HASH_EXT = {".py", ".sh"}
APPLICABLE_EXT = JS_EXT | CSS_EXT | HASH_EXT | {".el", ".hbs"}

EXCLUDED_SEGMENTS = {
    "node_modules", "build", "dist", "vendor", "vendored", ".claude", ".changeset",
    "fixtures", "__fixtures__", "fixture", "generated", "__generated__",
    "third_party", "third-party", "coverage", ".git",
}
EXCLUDED_PREFIXES = ("assets/content/",)
GENERATED_RE = re.compile(
    r"@generated|do not edit|auto-?generated|code generated|automatically generated",
    re.I,
)

# A paragraph is part of a header when it holds one of these.
STRONG_RE = re.compile(
    r"copyright|©|spdx-license-identifier|this file is part of|licen[cs]e|"
    r"\bgnu\b|\bgpl|general public|sil open font|\bofl\b|warranty",
    re.I,
)
# A line inside a header paragraph that still reads as header text.
LOOSE_RE = re.compile(
    r"copyright|©|\(c\)|spdx|this file is part of|licen[cs]|\bgnu\b|\bgpl|"
    r"general public|warrant|merchantab|fitness|free software|redistribut|"
    r"\bmodify\b|foundation|gnu\.org|you should have received|your option|"
    r"later version|under the|project root|franklin|boston|\b51\b|"
    r"all rights reserved|sil open font|\bofl\b|you may|permission",
    re.I,
)
ANCHOR_RE = re.compile(r"copyright|©|spdx-license-identifier|this file is part of", re.I)
COPYRIGHT_RE = re.compile(r"copyright|©", re.I)
OWNER_RE = re.compile(r"tom rodriguez|heroiclands contributors", re.I)
SPDX_RE = re.compile(r"SPDX-License-Identifier:\s*([^\s*]+)")
YEAR_RE = re.compile(r"\b(19\d\d|20\d\d)\b")
ELISP_META_RE = re.compile(
    r"^;;\s*(Author|Authors|Maintainer|Version|Package-Version|Package-Requires|"
    r"Keywords|URL|Homepage|Created):",
)
CODING_RE = re.compile(r"^[ \t\f]*#.*?coding[:=]")
PREFIX_RE = re.compile(r"^\s*(//|#|;+)\s?")


def canonical_lines(first: int, last: int, spdx: str) -> list[str]:
    years = str(last) if first >= last else f"{first}-{last}"
    return [
        "This file is part of HeroicLands.",
        f"Copyright (c) {years} {HOLDER}",
        f"SPDX-License-Identifier: {spdx}",
    ]


def render(style: str, body: list[str]) -> list[str]:
    """Return the header lines for a style: a line prefix, 'block' or 'hbs'."""
    if style == "block":
        return ["/*"] + [f" * {line}" for line in body] + [" */"]
    if style == "hbs":
        return ["{{!--"] + body + ["--}}"]
    return [f"{style} {line}" for line in body]


def is_applicable(rel: str, first_line: str = "") -> bool:
    name = rel.rsplit("/", 1)[-1]
    ext = os.path.splitext(name)[1].lower()
    if ext in APPLICABLE_EXT:
        return not (
            ".min." in name or name.endswith((".d.ts", ".d.mts", ".d.cts"))
        )
    return ext == "" and first_line.startswith("#!")


def path_excluded(rel: str) -> bool:
    if rel.startswith(EXCLUDED_PREFIXES):
        return True
    return any(seg in EXCLUDED_SEGMENTS for seg in rel.split("/")[:-1])


def installed_hook_copy(rel: str) -> bool:
    return ".githooks" in rel.split("/")[:-1]


def default_style(ext: str) -> str:
    if ext in CSS_EXT or ext == ".css":
        return "block"
    if ext == ".hbs":
        return "hbs"
    if ext == ".el":
        return ";;"
    if ext in HASH_EXT or ext == "":
        return "#"
    return "//"


def allowed_line_prefix(ext: str) -> Optional[str]:
    if ext in JS_EXT or ext == ".scss":
        return "//"
    if ext in HASH_EXT or ext == "":
        return "#"
    if ext == ".el":
        return ";"
    return None


def preamble_end(lines: list[str], ext: str) -> int:
    """Return the index of the first line after the lines that must stay first."""
    i = 0
    if lines and lines[0].startswith("#!"):
        i = 1
    elif lines and lines[0].startswith("<?xml"):
        i = 1
    elif ext == ".css" and lines and lines[0].lower().startswith("@charset"):
        i = 1
    elif ext == ".el" and lines and lines[0].startswith(";;;"):
        i = 1
        while i < len(lines) and ELISP_META_RE.match(lines[i]):
            i += 1
    if ext in HASH_EXT or ext == "":
        for k in range(i, min(i + 2, len(lines))):
            if CODING_RE.match(lines[k]) and k == i:
                i = k + 1
    return i


class Unclassified(Exception):
    pass


def _strip_block_line(line: str) -> str:
    s = line.strip()
    s = re.sub(r"^(/\*+!?|\{\{!(--)?)", "", s)
    s = re.sub(r"(\*+/|(--)?\}\})$", "", s)
    s = re.sub(r"^\*+\s?", "", s.strip())
    return s.strip()


def find_block(lines: list[str], s: int, ext: str):
    """Return (end, style, content) of a block comment at s, or None."""
    first = lines[s].lstrip()
    if first.startswith("{{!") and ext == ".hbs":
        style, closer = "hbs", re.compile(r"(--)?\}\}\s*$")
    elif first.startswith("/*") and ext != ".hbs":
        style, closer = "block", re.compile(r"\*/\s*$")
    else:
        return None
    for e in range(s, min(len(lines), s + 60)):
        if closer.search(lines[e]):
            content = [_strip_block_line(x) for x in lines[s : e + 1]]
            return e + 1, style, content
    raise Unclassified("block comment never closes within 60 lines")


def find_line_header(lines: list[str], s: int, ext: str):
    """Return (end, prefix, content) of a header written as line comments, or None."""
    prefix = allowed_line_prefix(ext)
    if prefix is None or not lines[s].lstrip().startswith(prefix):
        return None
    run_end = s
    while run_end < len(lines) and lines[run_end].lstrip().startswith(prefix):
        run_end += 1
    text = [PREFIX_RE.sub("", lines[k]).strip() for k in range(s, run_end)]
    # Split the run into paragraphs at empty comment lines.
    end = None
    k = 0
    while k < len(text):
        if text[k] == "":
            k += 1
            continue
        m = k
        while m < len(text) and text[m] != "":
            m += 1
        para = text[k:m]
        if not any(STRONG_RE.search(x) for x in para):
            break
        n = k
        while n < m and LOOSE_RE.search(text[n]):
            n += 1
        if n == k:
            break
        end = n
        if n < m:
            break
        k = m
    if end is None:
        return None
    # A licence word right after the header's end means it was cut short.
    for x in text[end : end + 3]:
        if x and STRONG_RE.search(x):
            raise Unclassified("licence text continues after the recognised header")
    first_prefix = re.match(r"^\s*(//|#|;+)", lines[s]).group(1)
    return s + end, first_prefix, text[:end]


def locate_header(lines: list[str], p: int, ext: str):
    """Return (start, end, style, content) of the header at or after p, or None."""
    s = p
    while s < len(lines) and lines[s].strip() == "":
        s += 1
    if s >= len(lines):
        return None
    found = find_block(lines, s, ext)
    if found:
        end, style, content = found
        if not any(ANCHOR_RE.search(x) for x in content):
            return None
        for x in content:
            if x and not LOOSE_RE.search(x):
                raise Unclassified("block comment mixes header and other text")
        return s, end, style, content
    found = find_line_header(lines, s, ext)
    if found:
        end, style, content = found
        return s, end, style, content
    return None


def analyse(content: list[str], repo: str):
    copyrights = [x for x in content if COPYRIGHT_RE.search(x)]
    if any(not OWNER_RE.search(x) for x in copyrights):
        return None
    years = [int(y) for x in copyrights for y in YEAR_RE.findall(x)]
    spdx = None
    for x in content:
        m = SPDX_RE.search(x)
        if m:
            spdx = m.group(1)
    if spdx is None and any(re.search(r"\bOFL\b|SIL Open Font", x) for x in content):
        spdx = OFL_ID
    return (min(years) if years else None), spdx


class Outcome:
    def __init__(self, action: str, new_text: Optional[str] = None, reason: str = ""):
        self.action = action  # unchanged, normalized, added, skipped
        self.new_text = new_text
        self.reason = reason


def transform(
    text: str,
    rel: str,
    repo: str,
    last: int,
    first_year: Callable[[str], Optional[int]],
    git_first: bool = False,
) -> Outcome:
    ext = os.path.splitext(rel)[1].lower()
    bom = text.startswith("﻿")
    if bom:
        text = text[1:]
    eol = "\r\n" if "\r\n" in text else "\n"
    lines = text.replace("\r\n", "\n").split("\n")
    if not text.strip():
        return Outcome("skipped", reason="empty file")
    if any(GENERATED_RE.search(x) for x in lines[:10]):
        return Outcome("skipped", reason="generated file")
    p = preamble_end(lines, ext)
    try:
        located = locate_header(lines, p, ext)
    except Unclassified as err:
        return Outcome("skipped", reason=f"unclassified: {err}")

    header_year = None
    spdx = OFL_ID if repo in OFL_REPOS else DEFAULT_ID
    if located:
        parsed = analyse(located[3], repo)
        if parsed is None:
            return Outcome("skipped", reason="other copyright holder")
        header_year, found_id = parsed
        spdx = found_id or spdx

    if header_year and not git_first:
        first = header_year
    else:
        first = first_year(rel) or header_year or last
    first = max(MIN_YEAR, min(first, last))
    body = canonical_lines(first, last, spdx)

    if located:
        s, e, style, _ = located
        new_header = render(style, body)
        rest = lines[e:]
        head = lines[:s]
        action = "normalized"
    else:
        style = default_style(ext)
        new_header = render(style, body)
        rest = lines[p:]
        head = lines[:p]
        action = "added"
    tail = rest if (rest and rest[0] == "") else [""] + rest
    if not rest:
        tail = [""]
    new_lines = head + new_header + tail
    new_text = eol.join(new_lines)
    if bom:
        new_text = "﻿" + new_text
    original = ("﻿" if bom else "") + text.replace("\r\n", "\n").replace("\n", eol)
    if new_text == original:
        return Outcome("unchanged")
    return Outcome(action, new_text)


# ---------------------------------------------------------------- git helpers


def git(repo: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True, text=True, errors="replace",
    )


class History:
    """First-commit years: one batched pass, then --follow for renamed files."""

    def __init__(self, repo: Path, runner=git):
        self.repo = repo
        self.run = runner
        self.added: dict[str, int] = {}
        out = self.run(
            repo, "log", "-M", "--diff-filter=A", "--name-only",
            "--format=@%ad", "--date=format:%Y",
        )
        year = None
        for line in (out.stdout if out.returncode == 0 else "").splitlines():
            if line.startswith("@"):
                year = int(line[1:]) if line[1:].isdigit() else None
            elif line and year is not None:
                self.added[line] = min(year, self.added.get(line, year))

    def first_year(self, rel: str) -> Optional[int]:
        if rel in self.added:
            return self.added[rel]
        out = self.run(
            self.repo, "log", "--diff-filter=A", "--follow",
            "--format=%ad", "--date=format:%Y", "--", rel,
        )
        years = [int(x) for x in out.stdout.split() if x.isdigit()] if out.returncode == 0 else []
        return min(years) if years else None


def tracked_files(repo: Path) -> list[str]:
    out = git(repo, "ls-files", "-z")
    return [x for x in out.stdout.split("\0") if x]


def default_repos() -> list[Path]:
    return [
        d for d in sorted(ROOT.iterdir())
        if d.is_dir() and (d / ".git").exists() and d.name not in SKIP_REPOS
    ]


# ------------------------------------------------------------------ driver


def process_repo(repo: Path, last: int, write: bool, examples: int, git_first: bool = False):
    counts: Counter = Counter()
    skipped: list[tuple[str, str]] = []
    diffs: list[str] = []
    history = None
    for rel in tracked_files(repo):
        full = repo / rel
        if full.is_symlink() or not full.is_file():
            continue
        if installed_hook_copy(rel):
            counts["skipped: installed hook copy"] += 1
            skipped.append((rel, "installed hook copy"))
            continue
        ext = os.path.splitext(rel)[1].lower()
        first_line = ""
        if ext == "" and not path_excluded(rel):
            try:
                with open(full, "rb") as fh:
                    first_line = fh.readline(4).decode("latin-1")
            except OSError:
                continue
        if not is_applicable(rel, first_line):
            continue
        if path_excluded(rel):
            counts["skipped: excluded path"] += 1
            continue
        try:
            with open(full, "r", encoding="utf-8", newline="") as fh:
                text = fh.read()
        except (UnicodeDecodeError, OSError):
            counts["skipped: unreadable"] += 1
            skipped.append((rel, "unreadable"))
            continue
        if history is None:
            history = History(repo)
        outcome = transform(text, rel, repo.name, last, history.first_year, git_first)
        if outcome.action == "skipped":
            key = outcome.reason.split(":")[0]
            counts[f"skipped: {key}"] += 1
            skipped.append((rel, outcome.reason))
            continue
        counts[outcome.action] += 1
        if outcome.action == "unchanged":
            continue
        if len(diffs) < examples:
            diffs.append("".join(difflib.unified_diff(
                text.splitlines(True), outcome.new_text.splitlines(True),
                f"a/{rel}", f"b/{rel}", n=2,
            )))
        if write:
            with open(full, "w", encoding="utf-8", newline="") as fh:
                fh.write(outcome.new_text)
    return counts, skipped, diffs


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Normalize and add HeroicLands file headers.")
    ap.add_argument("--year", type=int, default=datetime.date.today().year,
                    help="last year shown in the header (default: current year)")
    ap.add_argument("--write", action="store_true", help="edit files (default: dry run)")
    ap.add_argument("--check", action="store_true",
                    help="exit non-zero if any applicable file differs; never writes")
    ap.add_argument("--repo", action="append", type=Path,
                    help="repository to process; repeatable (default: every checkout)")
    ap.add_argument("--force", action="store_true",
                    help="with --write, run on a repository with uncommitted changes")
    ap.add_argument("--git-first-year", action="store_true",
                    help="use the first-commit year even for a file whose header shows a year")
    ap.add_argument("--examples", type=int, default=5, help="example diffs per repository")
    ap.add_argument("--list-skipped", action="store_true", help="list every skipped file")
    args = ap.parse_args(argv)

    repos = [r.resolve() for r in args.repo] if args.repo else default_repos()
    write = args.write and not args.check
    differs = 0
    for repo in repos:
        if not (repo / ".git").exists():
            print(f"{repo}: not a git checkout, skipped")
            continue
        if write and not args.force:
            dirty = git(repo, "status", "--porcelain", "--untracked-files=no").stdout.strip()
            if dirty:
                print(f"{repo.name}: uncommitted changes, refusing to write (use --force)")
                continue
        counts, skipped, diffs = process_repo(repo, args.year, write, args.examples, args.git_first_year)
        print(f"== {repo.name} ({'written' if write else 'dry run'}, last year {args.year})")
        for key in sorted(counts):
            print(f"  {key}: {counts[key]}")
        differs += counts["normalized"] + counts["added"]
        notable = [s for s in skipped if args.list_skipped or not s[1].startswith(("empty", "generated"))]
        for rel, reason in notable[: None if args.list_skipped else 50]:
            print(f"  skipped {rel}: {reason}")
        if len(notable) > 50 and not args.list_skipped:
            print(f"  ... {len(notable) - 50} more skipped (use --list-skipped)")
        for d in diffs:
            print(d, end="" if d.endswith("\n") else "\n")
    if args.check and differs:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
