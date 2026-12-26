#!/usr/bin/env python3
"""No private names or home paths in any committed file, and nothing of a Node.js package."""
import os, re, subprocess, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
# A home folder of a real person; the placeholders of the docs and tests are fine.
HOME_PATH = re.compile(r"/(?:Users|home)/(?!(?:you|user|me|name|example|test|alice|bob|runner|shared)\b)[a-z][\w.-]*/", re.I)


def files():
    listed = subprocess.run(["git", "ls-files", "-z"], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    return [ROOT / n for n in listed.split("\0") if n and (ROOT / n).is_file()]


def terms():
    # Private names never stand in this public file: they come from a list outside the repository.
    path = Path(os.environ.get("OSS_PRIVATE_TERMS") or Path.home() / ".config/oss-audit/names.txt")
    if not path.exists(): return []
    words = [w.strip() for w in path.read_text().splitlines() if w.strip() and not w.startswith("#")]
    return [re.compile((r"\b" if re.match(r"\w", w) else "") + re.escape(w) + (r"\b" if re.search(r"\w$", w) else ""), re.I) for w in words]


class Neutrality(unittest.TestCase):
    def test_no_private_names(self):
        banned = [HOME_PATH, *terms()]
        hits = [str(f.relative_to(ROOT)) for f in files() if any(r.search(f.read_text("latin1")) for r in banned)]
        self.assertEqual(hits, [])

    def test_no_node_package(self):
        left = [str(f.relative_to(ROOT)) for f in files() if f.suffix in (".js", ".mjs", ".cjs", ".ts", ".rs") or f.name in ("package.json", "package-lock.json", "Cargo.toml")]
        self.assertEqual(left, [])


if __name__ == "__main__":
    unittest.main()
