"""Offline behavior test for `scripts/optin.sh --protect` (spec: specs/accessibility-enforcement, A11Y-3.1, A11Y-3.3).

optin.sh runs end to end. A stub `curl` answers the shell's repo lookup, and a test-only `sitecustomize`
module routes the protect step's urllib calls to an in-memory GitHub built from FAKE_GH (JSON). The PUT
protection body is captured, so the test asserts on the required checks the script would configure.
"""

import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "optin.sh"
APP = 15368
REPO = "KyPython/target"
SHA = "f" * 40
HUMAN = "a11y-human-review"
CHECK = "ai-governance / verdict"

CURL_STUB = r"""#!/usr/bin/env python3
import json, sys
a = sys.argv[1:]
out = a[a.index("-o") + 1] if "-o" in a else None
open(out, "w").write(json.dumps({"default_branch": "main"}))
sys.stdout.write("200")
"""

SITECUSTOMIZE = r"""
import io, json, os, urllib.error, urllib.parse, urllib.request
_state = json.load(open(os.environ["FAKE_GH"]))

class _Resp:
    def __init__(self, code, body): self.status, self._b = code, body
    def read(self): return self._b
    def __enter__(self): return self
    def __exit__(self, *a): return False

def _urlopen(req, *a, **k):
    u = urllib.parse.urlparse(req.full_url)
    path = urllib.parse.unquote(u.path) + ("?" + u.query if u.query else "")
    method = req.get_method()
    if method == "PUT":
        open(os.path.join(os.environ["CAPTURE"], "put.json"), "w").write(json.dumps(
            {"path": path, "body": json.loads(req.data)}))
        return _Resp(200, b"{}")
    code, body = _state.get(path.split("?")[0], (404, {"message": "Not Found"}))
    if code == "URLError":
        raise urllib.error.URLError(body)
    if code == "TimeoutError":
        raise TimeoutError(body)
    data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
    if code >= 400:
        raise urllib.error.HTTPError(req.full_url, code, "err", {}, io.BytesIO(data))
    return _Resp(code, data)

urllib.request.urlopen = _urlopen
"""


def check_run(name, suite, conclusion="success"):
    return {"name": name, "conclusion": conclusion, "app": {"id": APP}, "check_suite": {"id": suite}}


def fake_github(required, extra_runs=()):
    """A repo whose verdict and pull_request CI passed; `required` is the current branch-protection list."""
    runs = [check_run(CHECK, 1), check_run("test", 2), *extra_runs]
    wruns = [{"check_suite_id": 1, "path": ".github/workflows/ai-governance.yml", "event": "pull_request"},
             {"check_suite_id": 2, "path": ".github/workflows/ci.yml", "event": "pull_request"},
             {"check_suite_id": 3, "path": ".github/workflows/a11y-human-review.yml", "event": "workflow_run"}]
    r = f"/repos/{REPO}"
    return {
        f"{r}/branches/governance/enforce-ai-governance": (200, {"commit": {"sha": SHA}}),
        f"{r}/commits/{SHA}/check-runs": (200, {"check_runs": runs}),
        f"{r}/actions/runs": (200, {"workflow_runs": wruns}),
        f"{r}/contents/.github/workflows/ci.yml": (200, "on: pull_request\n"),
        f"{r}/contents/.github/workflows/a11y-human-review.yml":
            (200, "on:\n  workflow_run:\n    workflows: [Accessibility]\n  pull_request_review:\n"),
        f"{r}/branches/main/protection": (200, {"required_status_checks": {
            "checks": [{"context": c, "app_id": APP} for c in required]}}) if required is not None
            else (404, {"message": "Branch not protected"}),
        r: (200, {"allow_squash_merge": True}),
    }


def run_protect(state, dry_run=False):
    with tempfile.TemporaryDirectory() as d:
        bindir, pydir, cap = Path(d, "bin"), Path(d, "py"), Path(d, "cap")
        for p in (bindir, pydir, cap):
            p.mkdir()
        curl = bindir / "curl"
        curl.write_text(CURL_STUB)
        curl.chmod(curl.stat().st_mode | stat.S_IEXEC)
        (pydir / "sitecustomize.py").write_text(SITECUSTOMIZE)
        Path(d, "gh.json").write_text(json.dumps(state))
        env = dict(os.environ, PATH=f"{bindir}{os.pathsep}{os.environ['PATH']}", PYTHONPATH=str(pydir),
                   GITHUB_TOKEN="stub", CAPTURE=str(cap), FAKE_GH=str(Path(d, "gh.json")),
                   DRY_RUN="1" if dry_run else "0", PYTHONDONTWRITEBYTECODE="1")
        res = subprocess.run(["bash", str(SCRIPT), "--protect", "target"], capture_output=True,
                             text=True, timeout=60, env=env)
        put = json.loads((cap / "put.json").read_text()) if (cap / "put.json").exists() else None
        return res, put


def required_checks(put):
    return {c["context"]: c["app_id"] for c in put["body"]["required_status_checks"]["checks"]}


class OptinProtect(unittest.TestCase):
    def test_A11Y_3_1_configured_human_review_check_is_preserved(self):
        cases = {
            "blocking run from workflow_run": [check_run(HUMAN, 3, "action_required")],
            "no run on this commit yet": [],
            "run outside any workflow suite": [check_run(HUMAN, 99, "action_required")],
        }
        for name, extra in cases.items():
            with self.subTest(case=name):
                res, put = run_protect(fake_github([CHECK, "test", HUMAN, "old-ci"], extra))
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertEqual(put["path"], f"/repos/{REPO}/branches/main/protection")
                # A11Y-3.1 / A11Y-3.3: kept as a GitHub Actions Check Run next to the pull_request jobs,
                # while an unrelated stale context that did not run on the PR is still dropped.
                self.assertEqual(required_checks(put), {CHECK: APP, "test": APP, HUMAN: APP})
                self.assertIn(f"kept: {HUMAN}", res.stdout)
                self.assertIn("old-ci (previously required, did not run on PR - dropped)", res.stdout)
                self.assertNotIn(f"not required: {HUMAN}", res.stdout)

    def test_A11Y_3_1_human_review_is_not_added_when_not_configured(self):
        for name, required in {"protected without it": [CHECK, "test"], "unprotected branch": None}.items():
            with self.subTest(case=name):
                res, put = run_protect(fake_github(required, [check_run(HUMAN, 3, "success")]))
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertEqual(required_checks(put), {CHECK: APP, "test": APP})

    def test_A11Y_3_1_dry_run_reports_the_preserved_check_without_writing(self):
        res, put = run_protect(fake_github([CHECK, HUMAN]), dry_run=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIsNone(put)
        self.assertIn(f"required checks = {sorted([CHECK, 'test', HUMAN])}", res.stdout)
        self.assertIn("DRY RUN - protection not changed", res.stdout)

    def test_A11Y_3_1_protection_read_error_aborts_without_putting(self):
        cases = {
            "HTTP 401 unauthorized": (401, {"message": "Bad credentials"}, False),
            "HTTP 403 forbidden": (403, {"message": "Forbidden"}, False),
            "HTTP 429 rate limited": (429, {"message": "API rate limit exceeded"}, False),
            "HTTP 500 server error": (500, {"message": "Internal Server Error"}, False),
            "HTTP 502 plain text gateway error": (502, "Bad Gateway", False),
            "HTTP 500 in dry run": (500, {"message": "Internal Server Error"}, True),
        }
        for name, (status, body, dry_run) in cases.items():
            with self.subTest(case=name):
                state = fake_github([CHECK, "test", HUMAN])
                state[f"/repos/{REPO}/branches/main/protection"] = (status, body)
                res, put = run_protect(state, dry_run=dry_run)
                self.assertEqual(res.returncode, 4, f"stdout={res.stdout!r} stderr={res.stderr!r}")
                self.assertIsNone(put, "must not PUT branch protection when existing protection could not be read")
                self.assertIn("NOT PROTECTED", res.stderr)
                self.assertIn(f"HTTP {status}", res.stderr)
                expected_msg = body["message"] if isinstance(body, dict) else body
                self.assertIn(expected_msg, res.stderr)

    def test_A11Y_3_1_protection_read_malformed_or_transport_error_exits_4(self):
        cases = {
            "HTTP 200 invalid JSON": (200, "{invalid json", False, None),
            "URLError connection failure": ("URLError", "connection refused", False, "connection refused"),
            "TimeoutError socket timeout": ("TimeoutError", "timed out", False, "timed out"),
            "HTTP 200 invalid JSON in dry run": (200, "{invalid json", True, None),
        }
        for name, (status, body, dry_run, expected_detail) in cases.items():
            with self.subTest(case=name):
                state = fake_github([CHECK, "test", HUMAN])
                state[f"/repos/{REPO}/branches/main/protection"] = (status, body)
                res, put = run_protect(state, dry_run=dry_run)
                self.assertEqual(res.returncode, 4, f"stdout={res.stdout!r} stderr={res.stderr!r}")
                self.assertIsNone(put, "must not PUT branch protection when reading protection fails")
                self.assertIn("NOT PROTECTED: cannot read branch protection", res.stderr)
                self.assertNotIn("Traceback", res.stderr)
                if expected_detail:
                    self.assertIn(expected_detail, res.stderr)


if __name__ == "__main__":
    unittest.main()
