"""Offline behavior test for the text scripts/optin.sh produces (ESE-15.1, ESE-15.6).

optin.sh is run end to end with stub `curl` and `git` programs on PATH, so no
network or real repository is touched. The stubs capture the contract file the
script writes and the pull-request body it POSTs. The test asserts on that
generated output, not on the script source.
"""

import json
import os
import re
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "optin.sh"

CURL_STUB = r"""#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]
url = a[-1]
out = a[a.index("-o") + 1] if "-o" in a else None
method = a[a.index("-X") + 1] if "-X" in a else "GET"
data = a[a.index("-d") + 1] if "-d" in a else None
code, body = "200", "{}"
if url.endswith("/branches/governance/enforce-ai-governance"):
    code = "404"
elif "/commits/" in url:
    body = json.dumps({"sha": "0" * 40})
elif "AGENTS.governance.md" in url:
    body = "<!-- AI-GOVERNANCE:v1 -->\n"
elif "ai-governance.yml" in url:
    body = "name: x\n"
elif url.endswith("/user"):
    body = json.dumps({"login": "tester", "id": 1})
elif method == "POST" and url.endswith("/pulls"):
    open(os.path.join(os.environ["CAPTURE"], "pr.json"), "w").write(data)
    body = json.dumps({"html_url": "https://example.invalid/pr/1"})
elif url.endswith("/repos/KyPython/target"):
    body = json.dumps({"default_branch": "main"})
if out:
    open(out, "w").write(body)
    sys.stdout.write(code)
else:
    sys.stdout.write(body)
"""

# The stub clone seeds the files named in SEED (JSON {path: text}) and snapshots them. `diff --cached
# --name-only` then reports exactly the files the script created or changed since the clone, and also
# records that list in CAPTURE/written.json, so the test compares the PR manifest against real writes.
GIT_STUB = r"""#!/usr/bin/env python3
import json, os, shutil, sys
a = sys.argv[1:]
while a[:1] == ["-c"]:
    a = a[2:]
cap = os.environ["CAPTURE"]
def tree(root):
    out = {}
    for d, _, names in os.walk(root):
        for n in names:
            p = os.path.join(d, n)
            out[os.path.relpath(p, root).replace(os.sep, "/")] = open(p, "rb").read().decode()
    return out
if a[:1] == ["clone"]:
    root = a[-1]
    os.makedirs(root)
    if os.environ.get("CONTRACTS", "1") == "1":
        os.makedirs(os.path.join(root, ".systems-thinking", "contracts"))
    for rel, text in json.loads(os.environ.get("SEED") or "{}").items():
        os.makedirs(os.path.dirname(os.path.join(root, rel)) or root, exist_ok=True)
        open(os.path.join(root, rel), "w").write(text)
    json.dump(tree(root), open(os.path.join(cap, "seed.json"), "w"))
elif a[:1] == ["diff"] and "--cached" in a and "--name-only" in a:
    seed = json.load(open(os.path.join(cap, "seed.json")))
    written = sorted(p for p, t in tree(".").items() if seed.get(p) != t)
    json.dump(written, open(os.path.join(cap, "written.json"), "w"))
    sys.stdout.write("".join(p + "\n" for p in written))
elif a[:1] == ["commit"] and os.path.isdir(".systems-thinking/contracts"):
    d = ".systems-thinking/contracts"
    for n in os.listdir(d):
        shutil.copy(os.path.join(d, n), os.path.join(os.environ["CAPTURE"], "contract.json"))
"""


def run_optin(seed=None, contracts=True):
    with tempfile.TemporaryDirectory() as d:
        bindir = Path(d, "bin")
        bindir.mkdir()
        for name, text in (("curl", CURL_STUB), ("git", GIT_STUB)):
            p = bindir / name
            p.write_text(text)
            p.chmod(p.stat().st_mode | stat.S_IEXEC)
        cap = Path(d, "cap")
        cap.mkdir()
        env = dict(os.environ, PATH=f"{bindir}{os.pathsep}{os.environ['PATH']}",
                   GITHUB_TOKEN="stub", CAPTURE=str(cap), SEED=json.dumps(seed or {}),
                   CONTRACTS="1" if contracts else "0")
        res = subprocess.run(["bash", str(SCRIPT), "target"], capture_output=True,
                             text=True, timeout=60, env=env)
        out = {"result": res}
        if (cap / "contract.json").exists():
            out["contract"] = json.loads((cap / "contract.json").read_text())
        if (cap / "pr.json").exists():
            out["pr_body"] = json.loads((cap / "pr.json").read_text())["body"]
        if (cap / "written.json").exists():
            out["written"] = json.loads((cap / "written.json").read_text())
        return out


def files_touched(body):
    """The `## Files touched` entries as diff-hygiene reads them (A11Y-9.1): every non-empty line after the
    heading up to the next level 2-6 heading, with the bullet marker and backticks removed. None if absent."""
    lines = body.splitlines()
    starts = [i for i, l in enumerate(lines) if re.fullmatch(r"##[ \t]*Files[ \t]+touched[ \t]*", l, re.I)]
    if not starts:
        return None
    entries = []
    for line in lines[starts[0] + 1:]:
        if re.match(r"#{2,6}(\s|$)", line):
            break
        cleaned = re.sub(r"^[-*]\s*", "", line.strip()).replace("`", "").strip()
        if cleaned:
            entries.append(cleaned)
    return entries


class OptinWording(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.out = run_optin()

    def test_ESE_15_6_optin_run_completes_with_stubs(self):
        r = self.out["result"]
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("contract", self.out)
        self.assertIn("pr_body", self.out)

    def test_ESE_15_6_generated_text_names_spec_author_as_enrolled_role(self):
        for label, text in (("contract intervention", self.out["contract"]["intervention"]),
                            ("PR body", self.out["pr_body"])):
            with self.subTest(label):
                self.assertNotIn("Kiro writes specs", text)
                plain = text.replace("`", "")
                self.assertIn("enrolled in roles.yml", plain)
                self.assertIn("Ky as owner override", plain)

    def test_ESE_15_1_generated_text_keeps_coders_and_merge_roles(self):
        self.assertIn("coders implement specs already on main", self.out["contract"]["intervention"])
        self.assertIn("Ky merges", self.out["pr_body"])


class OptinFilesTouched(unittest.TestCase):
    """A11Y-9.1 / A11Y-9.2: the opt-in PR body lists exactly the files the opt-in commit changes."""

    def assert_manifest_matches_writes(self, out, expected):
        self.assertEqual(out["result"].returncode, 0, out["result"].stderr)
        self.assertEqual(out["written"], expected)
        manifest = files_touched(out["pr_body"])
        self.assertIsNotNone(manifest, "PR body has no '## Files touched' section")
        self.assertEqual(sorted(manifest), expected)
        section = out["pr_body"].split("## Files touched", 1)[1]
        for line in filter(None, section.strip().splitlines()):
            self.assertRegex(line, r"^- `[^`]+`$", "manifest lines must be bare path bullets")

    def test_A11Y_9_1_fresh_repo_manifest_lists_every_created_file(self):
        out = run_optin()
        contracts = [p for p in out.get("written", []) if p.startswith(".systems-thinking/contracts/")]
        self.assertEqual(len(contracts), 1, out.get("written"))
        self.assertRegex(contracts[0], r"^\.systems-thinking/contracts/\d{4}-\d{2}-\d{2}-enforce-ai-governance\.json$")
        self.assert_manifest_matches_writes(out, sorted([
            ".github/CODEOWNERS", ".github/workflows/ai-governance.yml", "AGENTS.md", contracts[0]]))

    def test_A11Y_9_2_untouched_files_are_not_in_the_manifest(self):
        # CODEOWNERS and a current AGENTS.md section already exist and there is no contracts directory,
        # so the commit changes only the caller workflow; nothing else may appear in the manifest.
        out = run_optin(seed={".github/CODEOWNERS": "* @KyPython\n", "AGENTS.md": "<!-- AI-GOVERNANCE:v1 -->\n"},
                        contracts=False)
        self.assert_manifest_matches_writes(out, [".github/workflows/ai-governance.yml"])


if __name__ == "__main__":
    unittest.main()
