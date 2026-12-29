# This file is part of HeroicLands.
# Copyright (c) 2026 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
# SPDX-License-Identifier: GPL-3.0-or-later
"""Tests for update-header.py. Run: python3 -m unittest discover -s scripts"""

import importlib.util
import subprocess
import tempfile
import unittest
from pathlib import Path

_spec = importlib.util.spec_from_file_location(
    "update_header", Path(__file__).with_name("update-header.py")
)
uh = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(uh)

EM = "—"
LINE2 = f'Copyright (c) 2024-2027 Tom Rodriguez ("Toasty") {EM} <toasty@heroiclands.org>'
OLD2 = f'Copyright (c) 2024-2026 Tom Rodriguez ("Toasty") {EM} <toasty@heroiclands.org>'


def canon(prefix, line2=LINE2, spdx="GPL-3.0-or-later"):
    return [
        f"{prefix} This file is part of HeroicLands.",
        f"{prefix} {line2}",
        f"{prefix} SPDX-License-Identifier: {spdx}",
    ]


def run(text, rel, repo="thalorna", year=2027, first=2024):
    return uh.transform(text, rel, repo, year, lambda _p: first)


class Styles(unittest.TestCase):
    def test_add_js_line(self):
        out = run("export const a = 1;\n", "src/a.mjs")
        self.assertEqual(out.action, "added")
        self.assertEqual(out.new_text, "\n".join(canon("//")) + "\n\nexport const a = 1;\n")

    def test_add_python_after_shebang(self):
        out = run("#!/usr/bin/env python3\nprint(1)\n", "tools/x.py")
        self.assertEqual(
            out.new_text,
            "#!/usr/bin/env python3\n" + "\n".join(canon("#")) + "\n\nprint(1)\n",
        )

    def test_add_extensionless_shell(self):
        out = run("#!/bin/sh\necho hi\n", "githooks/pre-commit")
        self.assertTrue(out.new_text.startswith("#!/bin/sh\n# This file is part of"))

    def test_add_css_block(self):
        out = run("a { color: red; }\n", "s/a.css")
        self.assertTrue(out.new_text.startswith("/*\n * This file is part of HeroicLands.\n"))
        self.assertIn(" */\n\na { color", out.new_text)

    def test_css_charset_stays_first(self):
        out = run('@charset "utf-8";\na{}\n', "a.css")
        self.assertTrue(out.new_text.startswith('@charset "utf-8";\n/*'))

    def test_add_hbs(self):
        out = run("<div></div>\n", "t/a.hbs")
        self.assertTrue(out.new_text.startswith("{{!--\nThis file is part of HeroicLands.\n"))
        self.assertIn("--}}\n\n<div>", out.new_text)

    def test_add_elisp_after_first_line_and_metadata(self):
        src = ";;; a.el --- demo -*- lexical-binding: t; -*-\n;; Author: X\n\n;;; Code:\n(foo)\n"
        out = run(src, "a.el")
        lines = out.new_text.split("\n")
        self.assertEqual(lines[0], ";;; a.el --- demo -*- lexical-binding: t; -*-")
        self.assertEqual(lines[1], ";; Author: X")
        self.assertEqual(lines[2], ";; This file is part of HeroicLands.")
        self.assertIn(";;; Code:", out.new_text)

    def test_xml_line_stays_first(self):
        out = run("<?xml version='1.0'?>\nx\n", "a.hbs")
        self.assertTrue(out.new_text.startswith("<?xml version='1.0'?>\n{{!--"))


class Variants(unittest.TestCase):
    def test_long_sohl_block(self):
        src = (
            "/*\n * This file is part of the Song of Heroic Lands (SoHL) system for Foundry VTT.\n"
            f" * {OLD2}\n *\n * This work is licensed under the GNU General Public License v3.0 (GPLv3).\n"
            " * You may copy, modify, and distribute it under the terms of that license.\n *\n"
            " * For full terms, see the LICENSE.md file in the project root or visit:\n"
            " * https://www.gnu.org/licenses/gpl-3.0.html\n"
            " *\n * SPDX-License-Identifier: GPL-3.0-or-later\n */\n\nimport x from 'y';\n"
        )
        out = run(src, "a.ts")
        self.assertEqual(out.action, "normalized")
        self.assertTrue(out.new_text.startswith("/*\n * This file is part of HeroicLands.\n"))
        self.assertTrue(out.new_text.endswith(" */\n\nimport x from 'y';\n"))
        self.assertNotIn("gnu.org", out.new_text)

    def test_three_line_old_sohl(self):
        src = "\n".join([
            "// This file is part of the Song of Heroic Lands (SoHL) system for Foundry VTT.",
            f"// {OLD2}",
            "// SPDX-License-Identifier: GPL-3.0-or-later",
            "",
            "code();",
            "",
        ])
        out = run(src, "a.js")
        self.assertEqual(out.new_text, "\n".join(canon("//")) + "\n\ncode();\n")

    def test_without_dash_and_email(self):
        src = '// Copyright (c) 2026 Tom Rodriguez ("Toasty")\n// SPDX-License-Identifier: GPL-3.0-or-later\n\nx;\n'
        out = run(src, "a.js", first=2026)
        self.assertEqual(out.new_text.split("\n")[1], f'// Copyright (c) 2026-2027 Tom Rodriguez ("Toasty") {EM} <toasty@heroiclands.org>')

    def test_two_line_python_with_docstring(self):
        src = f'# {OLD2}\n# SPDX-License-Identifier: GPL-3.0-or-later\n"""Doc."""\n'
        out = run(src, "a.py")
        self.assertEqual(out.new_text, "\n".join(canon("#")) + '\n\n"""Doc."""\n')

    def test_contributors_and_en_dash(self):
        src = "// Copyright (C) 2025–2026 HeroicLands contributors\n\nx;\n"
        out = run(src, "a.mjs", first=2025)
        self.assertIn("Copyright (c) 2025-2027 Tom Rodriguez", out.new_text)

    def test_plain_tom_rodriguez(self):
        src = "// Copyright (C) 2025 Tom Rodriguez\n// SPDX-License-Identifier: GPL-3.0-or-later\nx;\n"
        out = run(src, "a.mjs", first=2025)
        self.assertEqual(out.action, "normalized")
        self.assertIn("\n\nx;\n", out.new_text)

    def test_hbs_old_header(self):
        src = (
            "{{!--\nThis file is part of the Song of Heroic Lands (SoHL) system for Foundry VTT.\n"
            f'Copyright (c) 2024–2026 Tom Rodriguez ("Toasty") <toasty@heroiclands.org>\n\n'
            "Licensed under the GNU General Public License v3.0 (GPLv3).\n"
            "You may copy, modify, and distribute this file under the terms of that license.\n\n"
            "See LICENSE.md in the project root or:\nhttps://www.gnu.org/licenses/gpl-3.0.html\n--}}\n<p></p>\n"
        )
        out = run(src, "a.hbs")
        self.assertEqual(out.action, "normalized")
        self.assertTrue(out.new_text.endswith("--}}\n\n<p></p>\n"))
        self.assertNotIn("Licensed", out.new_text)

    def test_block_keeps_block_and_scss_line_keeps_line(self):
        out = run("// SPDX-License-Identifier: GPL-3.0-or-later\na{}\n", "a.scss", first=2026)
        self.assertTrue(out.new_text.startswith("// This file is part of HeroicLands."))

    def test_crlf_and_bom_preserved(self):
        src = "﻿x;\r\ny;\r\n"
        out = run(src, "a.js")
        self.assertTrue(out.new_text.startswith("﻿// This file"))
        self.assertNotIn("\r\n\n", out.new_text)
        self.assertEqual(out.new_text.count("\r\n"), 6)
        self.assertEqual(out.new_text.count("\n"), 6)

    def test_ofl_kept(self):
        src = f'# Copyright (c) 2026 Tom Rodriguez ("Toasty") {EM} <toasty@heroiclands.org>\n# SPDX-License-Identifier: OFL-1.1\n"""D."""\n'
        out = run(src, "tools/a.py", repo="other", first=2026)
        self.assertIn("SPDX-License-Identifier: OFL-1.1", out.new_text)

    def test_fonts_repo_defaults_to_ofl(self):
        out = run("print(1)\n", "a.py", repo="fonts")
        self.assertIn("OFL-1.1", out.new_text)

    def test_fonts_repo_keeps_explicit_gpl(self):
        src = "# Copyright (c) 2026 Tom Rodriguez\n# SPDX-License-Identifier: GPL-3.0-or-later\nx\n"
        self.assertIn("GPL-3.0-or-later", run(src, "a.sh", repo="fonts", first=2026).new_text)

    def test_header_year_kept_by_default(self):
        src = "// Copyright (c) 2024-2026 Tom Rodriguez\nx;\n"
        out = uh.transform(src, "a.js", "r", 2027, lambda _p: 2026)
        self.assertIn("2024-2027", out.new_text)
        out = uh.transform(src, "a.js", "r", 2027, lambda _p: 2026, True)
        self.assertIn("2026-2027", out.new_text)

    def test_other_spdx_kept(self):
        src = "// Copyright (c) 2026 Tom Rodriguez\n// SPDX-License-Identifier: MIT\nx;\n"
        self.assertIn("MIT", run(src, "a.js", first=2026).new_text)


class Years(unittest.TestCase):
    def test_single_year(self):
        out = run("x;\n", "a.js", year=2027, first=2027)
        self.assertIn("Copyright (c) 2027 Tom", out.new_text)

    def test_floor_2024_and_ceiling(self):
        self.assertIn("2024-2027", run("x;\n", "a.js", first=2019).new_text)
        self.assertIn("(c) 2026 Tom", run("x;\n", "a.js", year=2026, first=2030).new_text)

    def test_falls_back_to_header_year(self):
        src = "// Copyright (c) 2025 Tom Rodriguez\nx;\n"
        out = uh.transform(src, "a.js", "r", 2027, lambda _p: None)
        self.assertIn("2025-2027", out.new_text)

    def test_no_history_no_header_uses_last(self):
        out = uh.transform("x;\n", "a.js", "r", 2027, lambda _p: None)
        self.assertIn("(c) 2027 Tom", out.new_text)

    def test_history_with_mock_runner(self):
        calls = []

        def runner(repo, *args):
            calls.append(args)
            if "--follow" in args:
                return subprocess.CompletedProcess(args, 0, "2025\n2024\n", "")
            return subprocess.CompletedProcess(args, 0, "@2026\na.js\n@2025\na.js\nb.js\n", "")

        h = uh.History(Path("."), runner)
        self.assertEqual(h.first_year("a.js"), 2025)
        self.assertEqual(h.first_year("b.js"), 2025)
        self.assertEqual(h.first_year("renamed.js"), 2024)

    def test_history_unavailable(self):
        def runner(repo, *args):
            return subprocess.CompletedProcess(args, 128, "", "fatal")

        h = uh.History(Path("."), runner)
        self.assertIsNone(h.first_year("a.js"))


class Idempotence(unittest.TestCase):
    CASES = [
        ("x;\n", "a.ts"), ("#!/bin/sh\nls\n", "run"), ("a{}\n", "a.scss"),
        ("<b></b>\n", "a.hbs"), ("(x)\n", "a.el"), ("print(1)\n", "a.py"),
        ("// Copyright (c) 2025 Tom Rodriguez\nx;\n", "a.js"),
    ]

    def test_second_run_changes_nothing(self):
        for src, rel in self.CASES:
            first = run(src, rel)
            again = run(first.new_text, rel)
            self.assertEqual(again.action, "unchanged", rel)


class Skips(unittest.TestCase):
    def test_other_holder_skipped(self):
        for src in (
            "/* Copyright (c) 2020 Free Software Foundation, Inc. */\nx;\n",
            "// Copyright (c) 2020 SIL Global\nx;\n",
            "# Copyright (c) 2020 N. Robin Crossby\nx = 1\n",
        ):
            ext = ".py" if src.startswith("#") else ".js"
            out = run(src, "a" + ext)
            self.assertEqual(out.action, "skipped", src)
            self.assertIn("other copyright holder", out.reason)

    def test_generated_skipped(self):
        self.assertEqual(run("// @generated\nx;\n", "a.js").action, "skipped")

    def test_description_comment_gets_header_above(self):
        out = run("// Build every font.\n// Then more.\nx;\n", "a.js")
        self.assertEqual(out.action, "added")
        self.assertIn("\n\n// Build every font.\n", out.new_text)

    def test_path_rules(self):
        for rel in ("node_modules/a/b.js", "build/x.js", "dist/x.js", "vendor/x.js",
                    ".claude/x.js", ".changeset/x.js", "assets/content/x.js",
                    "ci/fixtures/x.js", "a/b/generated/x.js"):
            self.assertTrue(uh.path_excluded(rel), rel)
        self.assertFalse(uh.path_excluded("src/x.js"))

    def test_applicability(self):
        for rel in ("a.md", "a.json", "a.yaml", "a.html", "a.min.js", "a.d.ts", "package-lock.json"):
            self.assertFalse(uh.is_applicable(rel), rel)
        for rel in ("a.js", "a.mts", "a.tsx", "a.sh", "a.el", "a.hbs", "a.scss"):
            self.assertTrue(uh.is_applicable(rel), rel)
        self.assertTrue(uh.is_applicable("bin/tool", "#!/b"))
        self.assertFalse(uh.is_applicable("bin/tool", "abc"))


class EndToEnd(unittest.TestCase):
    def test_write_check_and_dirty_refusal(self):
        with tempfile.TemporaryDirectory() as d:
            repo = Path(d) / "r"
            repo.mkdir()
            sh = lambda *a: subprocess.run(["git", "-C", str(repo), *a], check=True, capture_output=True)
            sh("init", "-q")
            sh("config", "user.email", "t@example.org")
            sh("config", "user.name", "t")
            (repo / "a.mjs").write_text("x;\n")
            (repo / "n.md").write_text("# no\n")
            sh("add", ".")
            sh("commit", "-qm", "init")
            self.assertEqual(uh.main(["--repo", str(repo), "--check", "--year", "2027"]), 1)
            self.assertEqual((repo / "a.mjs").read_text(), "x;\n")
            (repo / "a.mjs").write_text("y;\n")
            uh.main(["--repo", str(repo), "--write", "--year", "2027"])
            self.assertEqual((repo / "a.mjs").read_text(), "y;\n")
            uh.main(["--repo", str(repo), "--write", "--force", "--year", "2027"])
            self.assertIn("This file is part of HeroicLands.", (repo / "a.mjs").read_text())
            self.assertEqual((repo / "n.md").read_text(), "# no\n")
            sh("commit", "-qam", "h")
            self.assertEqual(uh.main(["--repo", str(repo), "--check", "--year", "2027"]), 0)

    def test_installed_hook_copies_skipped_and_canonical_sources_processed(self):
        self.assertTrue(uh.installed_hook_copy(".githooks/pre-commit"))
        self.assertTrue(uh.installed_hook_copy("sub/.githooks/x.sh"))
        self.assertFalse(uh.installed_hook_copy("githooks/pre-commit"))
        with tempfile.TemporaryDirectory() as d:
            repo = Path(d) / "r"
            (repo / ".githooks").mkdir(parents=True)
            (repo / "githooks").mkdir()
            sh = lambda *a: subprocess.run(["git", "-C", str(repo), *a], check=True, capture_output=True)
            sh("init", "-q")
            sh("config", "user.email", "t@example.org")
            sh("config", "user.name", "t")
            (repo / ".githooks" / "pre-commit").write_text("#!/bin/sh\nexit 0\n")
            (repo / ".githooks" / "check.sh").write_text("echo x\n")
            (repo / "githooks" / "pre-commit").write_text("#!/bin/sh\nexit 0\n")
            sh("add", ".")
            sh("commit", "-qm", "init")
            counts, skipped, _ = uh.process_repo(repo, 2027, False, 0)
            self.assertIn((".githooks/pre-commit", "installed hook copy"), skipped)
            self.assertIn((".githooks/check.sh", "installed hook copy"), skipped)
            self.assertEqual(counts["skipped: installed hook copy"], 2)
            self.assertEqual(counts["added"], 1)
            self.assertFalse(any(r.startswith("githooks/") for r, _ in skipped))


if __name__ == "__main__":
    unittest.main()
