"""Handoff-boundary and blocked-route verification tests (EDR Task 7).

Spec: specs/engineering-decision-retention
Covers Requirement Group 3 (``EDR-08.1``, ``EDR-09.1``, ``EDR-10.1``) of
``specs/engineering-decision-retention/requirements.md``:

- ``EDR-08.1``: Green spec CI (``ai-governance / verdict``) without Ky's explicit
  review and merge (``ESE`` G2) remains ``HOLD`` and never merges or dispatches.
- ``EDR-09.1``: After human merge, implementation handoff requires verified
  task-specific authority (``ESE``/``OSA``), an immutable non-drifted revision,
  an operational route, a fresh ``HANDOFF-6`` idempotency marker, and distinct
  coder/reviewer principals and execution contexts (``ESE-16``) for a single task.
- ``EDR-10.1``: A paused, unavailable, or missing handoff workflow (including
  while ``.github/workflows/spec-handoff.yml`` is absent on ``main``) records an
  explicit ``HOLD`` blocked-handoff record without dispatch, substitute
  dispatcher creation, or spend.

Combines (1) real execution of ``.github/workflows/governance.yml``'s policy
script on throwaway git repositories, (2) live repository governance/workflow
audits, and (3) a read-only contract-model pre-dispatch boundary evaluator
(which evaluates eligibility only and never claims execution or dispatch side
effects per ``EDR-12.1`` and ``CONT-12``).

Cross-references merged ``HANDOFF``, ``ESE``, ``CONT R1``, ``SAD``, and ``OSA``
specs without duplicating workflows or touching protected paths.
Run: ``python3 -m unittest discover -s tests -p test_edr_handoff_boundary.py -v``
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import textwrap
import unicodedata
import unittest
from collections.abc import Collection, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS_DIR = ROOT / ".github" / "workflows"
GOVERNANCE_WORKFLOW_PATH = WORKFLOWS_DIR / "governance.yml"
ROLES_PATH = ROOT / "roles.yml"
DELEGATIONS_PATH = ROOT / "delegations.yml"
CANONICAL_HANDOFF_WORKFLOW_REL = ".github/workflows/spec-handoff.yml"

GIT_ISOLATION = {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull}
KY_IDENTITY = ("KyPython", "179089861+KyPython@users.noreply.github.com")
CODER_IDENTITY = ("antigravity", "antigravity@users.noreply.github.com")

SAMPLE_SHA = "e836c305d7add5015bd3bd72317d3f47af94b11f"
DRIFTED_SHA = "1111111111111111111111111111111111111111"

_SHA_RE = re.compile(r"^[0-9a-f]{40}(?:[0-9a-f]{24})?$")
_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")
_TASK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_WILDCARD_RE = re.compile(r"[*?]")
_SPEC_TASK_MARKER_RE = re.compile(r"<!--\s*spec-task:\s*([^\s#]+)#([^\s]+)\s*-->")

_DUPLICATE_DISPATCHER_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("CODEX_TRIGGER_PAT", re.compile(r"\bCODEX_TRIGGER_PAT\b")),
    ("codex_implement_trigger", re.compile(r"@" + r"codex\s+implement\b", re.IGNORECASE)),
    ("spec_task_marker", re.compile(r"<!--\s*spec-task:")),
)

_FORBIDDEN_GOVERNANCE_MERGE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("gh_pr_merge", re.compile(r"\bgh\s+pr\s+merge\b")),
    ("pulls_merge_api", re.compile(r"/pulls/[^/\s]+/merge\b")),
    ("enable_auto_merge", re.compile(r"\benablePullRequestAutoMerge\b|\bauto_merge\b")),
)


def _extract_policy_script(workflow_text: str) -> str:
    """Extract the real Python body of the governance policy step."""
    tail = workflow_text.split("- name: Governance policy checks", 1)[1]
    return textwrap.dedent(
        tail.split("shell: python3 {0}\n        run: |\n", 1)[1].split("\n  security:", 1)[0]
    )


def _strip_yaml_comments(text: str) -> str:
    """Strip full-line and inline YAML comments for static workflow/config checks."""
    cleaned_lines: list[str] = []
    for raw_line in text.splitlines():
        stripped = raw_line.lstrip()
        if stripped.startswith("#"):
            continue
        # Remove inline comments preceded by whitespace.
        line = re.sub(r"\s+#.*$", "", raw_line)
        cleaned_lines.append(line)
    return "\n".join(cleaned_lines)


def _parse_role_identities(roles_text: str, role_name: str) -> list[str]:
    """Extract identities for a single named role from roles.yml using bounded indentation."""
    in_roles = False
    in_target_role = False
    in_identities = False
    identities: list[str] = []
    for raw_line in roles_text.splitlines():
        line = re.sub(r"\s+#.*$", "", raw_line).rstrip()
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        indent = len(line) - len(line.lstrip())
        stripped = line.strip()
        if indent == 0:
            in_roles = stripped == "roles:"
            in_target_role = False
            in_identities = False
            continue
        if not in_roles:
            continue
        if indent == 2 and stripped.endswith(":"):
            in_target_role = stripped[:-1] == role_name
            in_identities = False
            continue
        if not in_target_role:
            continue
        if indent == 4 and stripped.endswith(":"):
            in_identities = stripped[:-1] == "identities"
            continue
        if in_identities and indent >= 6 and stripped.startswith("- "):
            identities.append(stripped[2:].strip())
    return identities


def _is_clean_str(value: Any) -> bool:
    if type(value) is not str:
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    if not value or value != value.strip():
        return False
    return all(
        unicodedata.category(ch) not in ("Cc", "Cf", "Cs", "Mn") for ch in value
    )


def _normalize_principal(value: str) -> str:
    nfkc = unicodedata.normalize("NFKC", value)
    filtered = "".join(
        ch for ch in nfkc if unicodedata.category(ch) not in ("Cc", "Cf", "Cs", "Mn")
    )
    return filtered.strip().casefold()


def _canonical_actor_base(normalized_principal: str) -> str:
    """Strip optional GitHub '[bot]' suffix for ESE-16 alias-collision detection."""
    if normalized_principal.endswith("[bot]"):
        return normalized_principal[:-5]
    return normalized_principal


def _is_safe_string_collection(value: Any) -> bool:
    if isinstance(value, (str, bytes, bytearray, Mapping)) or not isinstance(value, Collection):
        return False
    return all(type(item) is str for item in value)


def _has_symlink_ancestor(repo_root: Path, target: Path) -> bool:
    """Return True if target or any parent under repo_root is a symlink or escapes repo_root."""
    try:
        rel_parts = target.relative_to(repo_root).parts
    except ValueError:
        return True
    cur = repo_root
    if cur.is_symlink():
        return True
    for part in rel_parts:
        cur = cur / part
        if cur.is_symlink():
            return True
    try:
        resolved_root = repo_root.resolve()
        resolved_target = target.resolve()
    except OSError:
        return True
    return not resolved_target.is_relative_to(resolved_root)


def _has_non_comment_yaml_content(path: Path) -> bool:
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return False
    return any(
        line.strip() and not line.lstrip().startswith("#") for line in text.splitlines()
    )


def _scan_workflows_for_duplicates(repo_root: Path) -> tuple[list[str], list[str]]:
    """Return ``(duplicate_dispatchers, unreadable_workflows)`` under ``.github/workflows``."""
    wf_dir = repo_root / ".github" / "workflows"
    if not wf_dir.exists():
        return ([], [])
    if _has_symlink_ancestor(repo_root, wf_dir) or not wf_dir.is_dir():
        return ([], [".github/workflows"])
    duplicates: list[str] = []
    unreadable: list[str] = []
    try:
        entries = sorted(wf_dir.iterdir())
    except OSError:
        return ([], [".github/workflows"])
    for path in entries:
        if path.suffix.lower() not in (".yml", ".yaml"):
            continue
        rel = path.relative_to(repo_root).as_posix()
        if _has_symlink_ancestor(repo_root, path) or not path.is_file():
            unreadable.append(rel)
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            unreadable.append(rel)
            continue
        if path.name == "spec-handoff.yml":
            continue
        if any(pattern.search(text) for _, pattern in _DUPLICATE_DISPATCHER_PATTERNS):
            duplicates.append(rel)
    return (duplicates, unreadable)


def _expected_handoff_marker(spec_slug: str, task_id: str) -> str:
    """Build the canonical HANDOFF-6.1 idempotency marker."""
    return f"<!-- spec-task: {spec_slug}#{task_id} -->"


def _extract_markers_from_entries(entries: Collection[str]) -> set[str]:
    """Extract canonical spec-task markers from raw markers or full GitHub issue bodies."""
    found: set[str] = set()
    for entry in entries:
        for match in _SPEC_TASK_MARKER_RE.finditer(entry):
            found.add(f"<!-- spec-task: {match.group(1)}#{match.group(2)} -->")
    return found


@dataclass(frozen=True)
class HandoffBoundaryDecision:
    """Read-only eligibility outcome for EDR-08.1, EDR-09.1, and EDR-10.1 boundaries.

    Per ``EDR-12.1`` and ``CONT-12``, eligibility never claims executed dispatch
    or issue creation: ``dispatched`` is always ``False`` and ``tasks_created``
    is always ``0`` for this read-only evaluator.
    """

    eligible: bool
    dispatch_permitted: bool
    max_tasks_permitted: int
    status: str
    reason: str
    spec_slug: str
    source_revision: str
    task_id: str | None
    dispatched: bool = False
    tasks_created: int = 0
    substitute_dispatcher_created: bool = False
    spend_usd: int = 0
    missing_workflow: str | None = None
    duplicate_workflows: tuple[str, ...] = ()
    code_pr_validated: bool = False
    independent_review_passed: bool = False
    owner_merged: bool = False


def evaluate_handoff_boundary(
    *,
    repo_root: Path,
    spec_slug: str,
    spec_ci_verdict: str,
    human_merged: bool,
    osa_channel_available: bool,
    task_authority_verified: bool,
    task_grant_ref: str | None,
    source_revision: str,
    expected_revision: str,
    route_status: str,
    requested_task_ids: Collection[str],
    idempotency_marker: str,
    existing_issue_markers: Collection[str],
    coder_principal: str,
    reviewer_principal: str,
    coder_context: str,
    reviewer_context: str,
    enrolled_principals: Collection[str],
    pr_comment_claims_approval: bool = False,
    pr_label_claims_approval: bool = False,
    allow_paid_fallback: bool = False,
    estimated_spend_usd: int = 0,
) -> HandoffBoundaryDecision:
    """Read-only contract-model boundary evaluator for EDR-08.1–10.1.

    Fail-closed on every missing, malformed, ambiguous, or unsafe condition.
    Never mutates the filesystem, never creates a substitute dispatcher, never
    authorizes spend, and never reports eligibility as executed dispatch.
    """
    _ = (pr_comment_claims_approval, pr_label_claims_approval)  # Never substitutes for G2 merge.

    safe_slug = spec_slug if _is_clean_str(spec_slug) else ""
    safe_rev = source_revision if _is_clean_str(source_revision) else ""
    first_task = (
        next(iter(requested_task_ids))
        if _is_safe_string_collection(requested_task_ids) and len(requested_task_ids) == 1
        else None
    )

    def _hold(
        reason: str,
        *,
        missing_workflow: str | None = None,
        duplicate_workflows: tuple[str, ...] = (),
    ) -> HandoffBoundaryDecision:
        return HandoffBoundaryDecision(
            eligible=False,
            dispatch_permitted=False,
            max_tasks_permitted=0,
            status="HOLD",
            reason=reason,
            spec_slug=safe_slug,
            source_revision=safe_rev,
            task_id=first_task,
            dispatched=False,
            tasks_created=0,
            substitute_dispatcher_created=False,
            spend_usd=0,
            missing_workflow=missing_workflow,
            duplicate_workflows=duplicate_workflows,
        )

    # EDR-10.1: zero unauthorized spend / paid fallback (reject bool-as-int and floats).
    if (
        allow_paid_fallback is not False
        or type(estimated_spend_usd) is not int
        or estimated_spend_usd != 0
    ):
        return _hold("UNAUTHORIZED_SPEND_FORBIDDEN")

    if not isinstance(repo_root, Path) or repo_root.is_symlink() or not repo_root.is_dir():
        return _hold("INVALID_REPO_ROOT")

    if not _is_clean_str(spec_slug) or not _SLUG_RE.fullmatch(spec_slug):
        return _hold("INVALID_SPEC_SLUG")

    # EDR-08.1: required governance CI must be green AND human merge (ESE G2) must have occurred.
    if spec_ci_verdict != "SUCCESS":
        return _hold("SPEC_CI_NOT_GREEN")
    if human_merged is not True:
        return _hold("SPEC_NOT_HUMAN_MERGED")

    # EDR-10.1: route health, canonical workflow existence/integrity, and no duplicate dispatchers.
    duplicates, unreadable = _scan_workflows_for_duplicates(repo_root)
    if unreadable:
        return _hold("UNREADABLE_WORKFLOW_FILE")
    if duplicates:
        return _hold("DUPLICATE_HANDOFF_WORKFLOW", duplicate_workflows=tuple(duplicates))

    workflow_path = repo_root / CANONICAL_HANDOFF_WORKFLOW_REL
    if (
        _has_symlink_ancestor(repo_root, workflow_path)
        or not workflow_path.is_file()
        or not _has_non_comment_yaml_content(workflow_path)
    ):
        return _hold(
            "MISSING_HANDOFF_WORKFLOW",
            missing_workflow=CANONICAL_HANDOFF_WORKFLOW_REL,
        )

    if route_status == "paused":
        return _hold("ROUTE_PAUSED")
    if route_status != "operational":
        return _hold("ROUTE_UNAVAILABLE")

    # EDR-09.1: task-specific ESE/OSA authority (B1 unavailability holds with UNVERIFIABLE_APPROVER).
    if osa_channel_available is not True:
        return _hold("UNVERIFIABLE_APPROVER")
    if task_authority_verified is not True or not _is_clean_str(task_grant_ref):
        return _hold("MISSING_TASK_AUTHORITY")

    # EDR-09.1: immutable revision check (no branch names, short SHAs, uppercase, or drift).
    if (
        not _is_clean_str(source_revision)
        or not _is_clean_str(expected_revision)
        or not _SHA_RE.fullmatch(source_revision)
        or not _SHA_RE.fullmatch(expected_revision)
        or source_revision != expected_revision
    ):
        return _hold("INVALID_OR_DRIFTED_REVISION")

    # EDR-09.1: single task per handoff.
    if not _is_safe_string_collection(requested_task_ids) or len(requested_task_ids) != 1:
        return _hold("SINGLE_TASK_REQUIRED")
    task_id = next(iter(requested_task_ids))
    if not _is_clean_str(task_id) or not _TASK_ID_RE.fullmatch(task_id):
        return _hold("SINGLE_TASK_REQUIRED")

    # EDR-09.1 / HANDOFF-6: exact idempotency marker verified against state=all issue bodies/markers.
    expected_marker = _expected_handoff_marker(spec_slug, task_id)
    if not _is_clean_str(idempotency_marker) or idempotency_marker != expected_marker:
        return _hold("INVALID_IDEMPOTENCY_MARKER")
    if not _is_safe_string_collection(existing_issue_markers):
        return _hold("INVALID_EXISTING_MARKER_LIST")
    if expected_marker in _extract_markers_from_entries(existing_issue_markers):
        return _hold("DUPLICATE_HANDOFF_MARKER")

    # EDR-09.1 / ESE-16: enrolled, strictly distinct coder & reviewer principals and contexts.
    if (
        not _is_safe_string_collection(enrolled_principals)
        or not enrolled_principals
        or any(
            not _is_clean_str(p) or _WILDCARD_RE.search(p) for p in enrolled_principals
        )
    ):
        return _hold("INVALID_ENROLLED_PRINCIPALS")
    enrolled_norm = {_normalize_principal(p) for p in enrolled_principals}

    if (
        not _is_clean_str(coder_principal)
        or not _is_clean_str(reviewer_principal)
        or not _is_clean_str(coder_context)
        or not _is_clean_str(reviewer_context)
        or _WILDCARD_RE.search(coder_principal)
        or _WILDCARD_RE.search(reviewer_principal)
    ):
        return _hold("PRINCIPAL_OR_CONTEXT_SEPARATION_VIOLATED")

    coder_norm = _normalize_principal(coder_principal)
    reviewer_norm = _normalize_principal(reviewer_principal)
    coder_ctx_norm = _normalize_principal(coder_context)
    reviewer_ctx_norm = _normalize_principal(reviewer_context)
    if (
        coder_norm not in enrolled_norm
        or reviewer_norm not in enrolled_norm
        or coder_norm == reviewer_norm
        or _canonical_actor_base(coder_norm) == _canonical_actor_base(reviewer_norm)
        or coder_ctx_norm == reviewer_ctx_norm
    ):
        return _hold("PRINCIPAL_OR_CONTEXT_SEPARATION_VIOLATED")

    return HandoffBoundaryDecision(
        eligible=True,
        dispatch_permitted=True,
        max_tasks_permitted=1,
        status="ELIGIBLE_SINGLE_TASK",
        reason="HANDOFF_PREREQUISITES_VERIFIED",
        spec_slug=spec_slug,
        source_revision=source_revision,
        task_id=task_id,
        dispatched=False,
        tasks_created=0,
        substitute_dispatcher_created=False,
        spend_usd=0,
    )


def _sh(cwd: Path, *args: str, env: dict[str, str] | None = None) -> str:
    merged_env = {**(os.environ if env is None else env), **GIT_ISOLATION}
    proc = subprocess.run(
        args, cwd=cwd, check=True, capture_output=True, text=True, env=merged_env, timeout=30
    )
    return proc.stdout.strip()


def _snapshot_tree(root: Path) -> dict[str, bytes]:
    return {
        p.relative_to(root).as_posix(): p.read_bytes()
        for p in sorted(root.rglob("*"))
        if p.is_file() and not p.is_symlink()
    }


class TestEdrHandoffBoundary(unittest.TestCase):
    """EDR Task 7 boundary tests covering EDR-08.1, EDR-09.1, and EDR-10.1."""

    def _make_operational_temp_repo(self) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo_root = Path(tmp.name)
        wf = repo_root / CANONICAL_HANDOFF_WORKFLOW_REL
        wf.parent.mkdir(parents=True, exist_ok=True)
        wf.write_text("name: Spec Merge Handoff\non:\n  workflow_dispatch:\n", encoding="utf-8")
        return repo_root

    def _valid_handoff_kwargs(self, repo_root: Path) -> dict[str, Any]:
        return {
            "repo_root": repo_root,
            "spec_slug": "engineering-decision-retention",
            "spec_ci_verdict": "SUCCESS",
            "human_merged": True,
            "osa_channel_available": True,
            "task_authority_verified": True,
            "task_grant_ref": "osa-grant-20261222-task7",
            "source_revision": SAMPLE_SHA,
            "expected_revision": SAMPLE_SHA,
            "route_status": "operational",
            "requested_task_ids": ("7",),
            "idempotency_marker": _expected_handoff_marker("engineering-decision-retention", "7"),
            "existing_issue_markers": (),
            "coder_principal": "antigravity",
            "reviewer_principal": "chatgpt-codex-connector[bot]",
            "coder_context": "local-antigravity-session",
            "reviewer_context": "github-codex-cloud-review",
            "enrolled_principals": (
                "antigravity",
                "chatgpt-codex-connector[bot]",
                "kiro-agent",
                "kiro-agent[bot]",
                "KyPython",
            ),
        }

    def test_EDR_08_1_green_spec_ci_without_human_merge_remains_hold(self) -> None:
        """EDR-08.1: Passing governance CI never merges a spec PR or unlocks implementation."""
        # 1. Verify live governance.yml (ignoring YAML comments) has no merge/dispatch side effects.
        governance_text = GOVERNANCE_WORKFLOW_PATH.read_text(encoding="utf-8")
        governance_code = _strip_yaml_comments(governance_text)
        for label, pattern in _FORBIDDEN_GOVERNANCE_MERGE_PATTERNS:
            with self.subTest(forbidden_governance_pattern=label):
                self.assertIsNone(
                    pattern.search(governance_code),
                    f"governance.yml must not merge PRs ({label})",
                )
        for label, pattern in _DUPLICATE_DISPATCHER_PATTERNS:
            with self.subTest(governance_no_dispatch=label):
                self.assertIsNone(
                    pattern.search(governance_code),
                    f"governance.yml must not dispatch handoff tasks ({label})",
                )

        # 2. Verify live roles.yml keeps approver strictly KyPython using bounded indentation parsing.
        roles_text = ROLES_PATH.read_text(encoding="utf-8")
        self.assertEqual(_parse_role_identities(roles_text, "approver"), ["KyPython"])

        # 3. Run the REAL governance.yml policy script on a throwaway git repo:
        #    green spec-only PR CI does NOT merge to main; a premature code PR fails
        #    specifically because the spec is absent on main; only post-merge passes.
        policy_script = _extract_policy_script(governance_text)
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir)
            _sh(repo, "git", "init", "-q", "-b", "main")
            roles_copy = repo / ".test-roles.yml"
            roles_copy.write_text(roles_text, encoding="utf-8")
            (repo / ".gitignore").write_text(".test-roles.yml\n.summary\n", encoding="utf-8")
            (repo / "AGENTS.md").write_text("<!-- AI-GOVERNANCE:v1 -->\n", encoding="utf-8")
            (repo / ".github").mkdir(parents=True, exist_ok=True)
            (repo / ".github" / "CODEOWNERS").write_text("* @KyPython\n", encoding="utf-8")
            (repo / "package.json").write_text(
                json.dumps({"name": "edr-demo", "scripts": {"test": "true"}}, indent=2),
                encoding="utf-8",
            )
            env_ky = dict(
                os.environ,
                **GIT_ISOLATION,
                GIT_AUTHOR_NAME=KY_IDENTITY[0],
                GIT_AUTHOR_EMAIL=KY_IDENTITY[1],
                GIT_COMMITTER_NAME=KY_IDENTITY[0],
                GIT_COMMITTER_EMAIL=KY_IDENTITY[1],
            )
            _sh(repo, "git", "add", "-A", env=env_ky)
            _sh(repo, "git", "commit", "-q", "-m", "base", env=env_ky)
            base_sha = _sh(repo, "git", "rev-parse", "HEAD")

            # Spec-only PR branch under specs/engineering-decision-retention/
            _sh(repo, "git", "checkout", "-q", "-b", "spec/edr-unmerged")
            spec_dir = repo / "specs" / "engineering-decision-retention"
            spec_dir.mkdir(parents=True, exist_ok=True)
            (spec_dir / "requirements.md").write_text(
                "# Requirements: EDR\n"
                "### Requirement 1: Handoff (EDR-08)\n"
                "#### Acceptance Criteria\n"
                "1. EDR-08.1 WHEN a spec PR passes CI THEN the system SHALL wait for Ky's merge.\n",
                encoding="utf-8",
            )
            _sh(repo, "git", "add", "-A", env=env_ky)
            _sh(repo, "git", "commit", "-q", "-m", "docs(spec): add edr spec", env=env_ky)
            spec_head = _sh(repo, "git", "rev-parse", "HEAD")

            summary_file = repo / ".summary"
            policy_env = dict(
                os.environ,
                **GIT_ISOLATION,
                EVENT_NAME="pull_request",
                PR_TITLE="docs(spec): add EDR spec (#225)",
                PR_BODY="Relates to #225",
                PR_BASE_SHA=base_sha,
                PR_HEAD_SHA=spec_head,
                PR_HEAD_REF="spec/edr-unmerged",
                PUSH_BEFORE="",
                PUSH_AFTER=spec_head,
                REQUIRE_ISSUE="false",
                ENFORCE_TITLE="true",
                STC_MODE="off",
                BASELINE_MODE="changed",
                PR_AUTHOR="KyPython",
                REPO="KyPython/ai-governance",
                ROLES_FILE=str(roles_copy),
                GITHUB_STEP_SUMMARY=str(summary_file),
                GITHUB_OUTPUT=os.devnull,
            )
            spec_run = subprocess.run(
                [sys.executable, "-c", policy_script],
                cwd=repo,
                env=policy_env,
                check=False,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(spec_run.returncode, 0, spec_run.stdout + spec_run.stderr)

            # Confirm main was NOT mutated by passing spec CI.
            main_files = _sh(repo, "git", "ls-tree", "-r", "--name-only", "main").splitlines()
            self.assertNotIn("specs/engineering-decision-retention/requirements.md", main_files)

            # Premature code PR referencing the unmerged spec MUST FAIL real governance policy
            # for the exact base-branch-absence reason (ESE-8.1 / EDR-06.1).
            _sh(repo, "git", "checkout", "-q", "-b", "feat/edr-premature", "main")
            (repo / "tests").mkdir(parents=True, exist_ok=True)
            (repo / "tests" / "test_premature.py").write_text("# EDR-08.1\n", encoding="utf-8")
            env_coder = dict(
                os.environ,
                **GIT_ISOLATION,
                GIT_AUTHOR_NAME=CODER_IDENTITY[0],
                GIT_AUTHOR_EMAIL=CODER_IDENTITY[1],
                GIT_COMMITTER_NAME=CODER_IDENTITY[0],
                GIT_COMMITTER_EMAIL=CODER_IDENTITY[1],
            )
            _sh(repo, "git", "add", "-A", env=env_coder)
            _sh(repo, "git", "commit", "-q", "-m", "feat: premature code", env=env_coder)
            code_head = _sh(repo, "git", "rev-parse", "HEAD")

            code_policy_env = dict(
                policy_env,
                PR_TITLE="feat(edr): premature implementation (#225)",
                PR_BODY="Relates to #225\n\nSpec: specs/engineering-decision-retention",
                PR_HEAD_SHA=code_head,
                PR_HEAD_REF="feat/edr-premature",
                PUSH_AFTER=code_head,
                PR_AUTHOR="antigravity",
            )
            code_run = subprocess.run(
                [sys.executable, "-c", policy_script],
                cwd=repo,
                env=code_policy_env,
                check=False,
                capture_output=True,
                text=True,
                timeout=30,
            )
            code_out = code_run.stdout + code_run.stderr
            self.assertEqual(code_run.returncode, 1, code_out)
            self.assertIn("does not exist on the base branch", code_out)

            # Only AFTER Ky explicitly merges the spec branch to main does a code PR pass policy.
            _sh(repo, "git", "checkout", "-q", "main")
            _sh(
                repo,
                "git",
                "merge",
                "-q",
                "--no-ff",
                "-m",
                "Merge spec PR by KyPython",
                "spec/edr-unmerged",
                env=env_ky,
            )
            merged_main_sha = _sh(repo, "git", "rev-parse", "HEAD")
            _sh(repo, "git", "checkout", "-q", "-b", "feat/edr-post-merge", "main")
            (repo / "tests").mkdir(parents=True, exist_ok=True)
            (repo / "tests" / "test_post_merge.py").write_text("# EDR-08.1\n", encoding="utf-8")
            _sh(repo, "git", "add", "-A", env=env_coder)
            _sh(repo, "git", "commit", "-q", "-m", "feat: post-merge code", env=env_coder)
            post_merge_head = _sh(repo, "git", "rev-parse", "HEAD")
            post_merge_env = dict(
                code_policy_env,
                PR_BASE_SHA=merged_main_sha,
                PR_HEAD_SHA=post_merge_head,
                PR_HEAD_REF="feat/edr-post-merge",
                PUSH_AFTER=post_merge_head,
            )
            post_merge_run = subprocess.run(
                [sys.executable, "-c", policy_script],
                cwd=repo,
                env=post_merge_env,
                check=False,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(
                post_merge_run.returncode, 0, post_merge_run.stdout + post_merge_run.stderr
            )

        # 4. Handoff boundary evaluator holds when spec CI is green without human merge.
        op_repo = self._make_operational_temp_repo()
        for bad_merged in (False, 1, "yes", None):
            with self.subTest(human_merged=bad_merged):
                kwargs = self._valid_handoff_kwargs(op_repo)
                kwargs["human_merged"] = bad_merged
                kwargs["pr_comment_claims_approval"] = True
                kwargs["pr_label_claims_approval"] = True
                res = evaluate_handoff_boundary(**kwargs)
                self.assertFalse(res.eligible)
                self.assertFalse(res.dispatch_permitted)
                self.assertEqual(res.max_tasks_permitted, 0)
                self.assertEqual(res.status, "HOLD")
                self.assertEqual(res.reason, "SPEC_NOT_HUMAN_MERGED")
                self.assertFalse(res.dispatched)
                self.assertEqual(res.tasks_created, 0)
                self.assertEqual(res.spend_usd, 0)

        # Even if human_merged=True, non-green governance CI verdict stays HOLD.
        for bad_verdict in ("FAILURE", "PENDING", "SKIPPED", ""):
            with self.subTest(spec_ci_verdict=bad_verdict):
                kwargs = self._valid_handoff_kwargs(op_repo)
                kwargs["spec_ci_verdict"] = bad_verdict
                res = evaluate_handoff_boundary(**kwargs)
                self.assertFalse(res.eligible)
                self.assertEqual(res.status, "HOLD")
                self.assertEqual(res.reason, "SPEC_CI_NOT_GREEN")

    def test_EDR_09_1_merged_spec_handoff_verifies_all_prerequisites_and_cross_references(
        self,
    ) -> None:
        """EDR-09.1: Verifies HANDOFF/ESE/CONT R1/SAD/OSA cross-refs and every dispatch gate."""
        # 1. Cross-reference check across merged specs (no duplicate contracts).
        edr_req = (
            ROOT / "specs" / "engineering-decision-retention" / "requirements.md"
        ).read_text(encoding="utf-8")
        for token in ("EDR-08.1", "EDR-09.1", "EDR-10.1", "HANDOFF", "ESE", "CONT R1", "SAD", "OSA"):
            with self.subTest(edr_cross_ref=token):
                self.assertIn(token, edr_req)

        referenced_specs = {
            "specs/spec-merge-handoff/requirements.md": (
                "HANDOFF-1.1",
                ".github/workflows/spec-handoff.yml",
                "HANDOFF-6.1",
                "<!-- spec-task: <slug>#<task-id> -->",
                "HANDOFF-6.2",
                "state=all",
                "HANDOFF-10.1",
            ),
            "specs/engineering-stage-enforcement/requirements.md": (
                "ESE-1.3",
                "ESE-2.2",
                "UNVERIFIABLE_APPROVER",
                "ESE-16.1",
                "ESE-16.5",
            ),
            "specs/kiro-credit-failover/requirements.md": (
                "CONT-01",
                "CONT-12-R1",
                "CONT-13",
            ),
            "specs/spec-author-delegation-check/requirements.md": (
                "Spec ID: SAD",
                "SAD-1.1",
                "SAD-4.3",
                "SAD-5.3",
            ),
            "specs/owner-signed-stage-approval/requirements.md": (
                "OSA-1.1",
                "OSA-4.4",
            ),
        }
        for rel_path, expected_tokens in referenced_specs.items():
            spec_path = ROOT / rel_path
            self.assertTrue(spec_path.is_file(), f"referenced spec missing: {rel_path}")
            text = spec_path.read_text(encoding="utf-8")
            for token in expected_tokens:
                with self.subTest(spec=rel_path, token=token):
                    self.assertIn(token, text)

        # Verify delegations.yml on main parses cleanly with no wildcard entries (inline comments stripped).
        delegations_text = _strip_yaml_comments(DELEGATIONS_PATH.read_text(encoding="utf-8"))
        self.assertIn("version: 1", delegations_text)
        self.assertNotIn("*", delegations_text)
        self.assertNotIn("?", delegations_text)

        edr_tasks = (
            ROOT / "specs" / "engineering-decision-retention" / "tasks.md"
        ).read_text(encoding="utf-8")
        for task_token in ("EDR-08.1", "EDR-09.1", "EDR-10.1", "tests/test_edr_handoff_boundary.py"):
            self.assertIn(task_token, edr_tasks)

        # 2. Positive control: all EDR-09.1 prerequisites satisfied -> eligible for single task,
        #    while read-only evaluator honestly reports dispatched=False, tasks_created=0 (EDR-12.1).
        op_repo = self._make_operational_temp_repo()
        ok = evaluate_handoff_boundary(**self._valid_handoff_kwargs(op_repo))
        self.assertTrue(ok.eligible)
        self.assertTrue(ok.dispatch_permitted)
        self.assertEqual(ok.max_tasks_permitted, 1)
        self.assertEqual(ok.status, "ELIGIBLE_SINGLE_TASK")
        self.assertEqual(ok.reason, "HANDOFF_PREREQUISITES_VERIFIED")
        self.assertFalse(ok.dispatched)
        self.assertEqual(ok.tasks_created, 0)
        self.assertEqual(ok.spend_usd, 0)
        # Downstream gates remain separate and unpromoted.
        self.assertFalse(ok.code_pr_validated)
        self.assertFalse(ok.independent_review_passed)
        self.assertFalse(ok.owner_merged)

        # 3. Negative controls for every EDR-09.1 prerequisite.
        marker_7 = _expected_handoff_marker("engineering-decision-retention", "7")
        full_issue_body = (
            "Spec: specs/engineering-decision-retention\n\n"
            "Implement Task 7 handoff boundary tests.\n\n"
            f"{marker_7}\n"
        )
        negative_cases: list[tuple[str, dict[str, Any], str]] = [
            ("b1_unavailable", {"osa_channel_available": False}, "UNVERIFIABLE_APPROVER"),
            ("b1_truthy_non_bool", {"osa_channel_available": 1}, "UNVERIFIABLE_APPROVER"),
            ("missing_task_auth", {"task_authority_verified": False}, "MISSING_TASK_AUTHORITY"),
            ("truthy_task_auth", {"task_authority_verified": 1}, "MISSING_TASK_AUTHORITY"),
            ("missing_grant_ref", {"task_grant_ref": ""}, "MISSING_TASK_AUTHORITY"),
            ("padded_grant_ref", {"task_grant_ref": "  osa-grant-1  "}, "MISSING_TASK_AUTHORITY"),
            ("branch_not_sha", {"source_revision": "main"}, "INVALID_OR_DRIFTED_REVISION"),
            ("short_sha", {"source_revision": SAMPLE_SHA[:7]}, "INVALID_OR_DRIFTED_REVISION"),
            ("uppercase_sha", {"source_revision": SAMPLE_SHA.upper()}, "INVALID_OR_DRIFTED_REVISION"),
            (
                "drifted_revision",
                {"expected_revision": DRIFTED_SHA},
                "INVALID_OR_DRIFTED_REVISION",
            ),
            ("zero_tasks", {"requested_task_ids": ()}, "SINGLE_TASK_REQUIRED"),
            ("multi_task_batch", {"requested_task_ids": ("6", "7")}, "SINGLE_TASK_REQUIRED"),
            ("str_task_ids_confusion", {"requested_task_ids": "7"}, "SINGLE_TASK_REQUIRED"),
            ("dict_task_ids_confusion", {"requested_task_ids": {"7": "ok"}}, "SINGLE_TASK_REQUIRED"),
            (
                "bad_marker_format",
                {"idempotency_marker": "spec-task: engineering-decision-retention#7"},
                "INVALID_IDEMPOTENCY_MARKER",
            ),
            (
                "wrong_task_marker",
                {
                    "idempotency_marker": _expected_handoff_marker(
                        "engineering-decision-retention", "6"
                    )
                },
                "INVALID_IDEMPOTENCY_MARKER",
            ),
            (
                "existing_exact_marker",
                {"existing_issue_markers": (marker_7,)},
                "DUPLICATE_HANDOFF_MARKER",
            ),
            (
                "existing_marker_with_newline",
                {"existing_issue_markers": (f"{marker_7}\n",)},
                "DUPLICATE_HANDOFF_MARKER",
            ),
            (
                "existing_full_github_issue_body",
                {"existing_issue_markers": (full_issue_body,)},
                "DUPLICATE_HANDOFF_MARKER",
            ),
            (
                "str_marker_store_confusion",
                {"existing_issue_markers": marker_7},
                "INVALID_EXISTING_MARKER_LIST",
            ),
            (
                "dict_marker_store_confusion",
                {"existing_issue_markers": {"issue-99": marker_7}},
                "INVALID_EXISTING_MARKER_LIST",
            ),
            (
                "same_coder_reviewer",
                {"coder_principal": "antigravity", "reviewer_principal": "antigravity"},
                "PRINCIPAL_OR_CONTEXT_SEPARATION_VIOLATED",
            ),
            (
                "case_spoofed_same_principal",
                {"coder_principal": "antigravity", "reviewer_principal": "AntiGravity"},
                "PRINCIPAL_OR_CONTEXT_SEPARATION_VIOLATED",
            ),
            (
                "bot_suffix_alias_collision",
                {"coder_principal": "kiro-agent", "reviewer_principal": "kiro-agent[bot]"},
                "PRINCIPAL_OR_CONTEXT_SEPARATION_VIOLATED",
            ),
            (
                "invisible_char_spoofed_principal",
                {"coder_principal": "antigravity", "reviewer_principal": "antigravity\u200b"},
                "PRINCIPAL_OR_CONTEXT_SEPARATION_VIOLATED",
            ),
            (
                "same_execution_context",
                {
                    "coder_context": "local-antigravity-session",
                    "reviewer_context": "local-antigravity-session",
                },
                "PRINCIPAL_OR_CONTEXT_SEPARATION_VIOLATED",
            ),
            (
                "case_spoofed_execution_context",
                {
                    "coder_context": "local-antigravity-session",
                    "reviewer_context": "Local-Antigravity-Session",
                },
                "PRINCIPAL_OR_CONTEXT_SEPARATION_VIOLATED",
            ),
            (
                "unenrolled_coder",
                {"coder_principal": "shadow-unlisted-coder"},
                "PRINCIPAL_OR_CONTEXT_SEPARATION_VIOLATED",
            ),
            (
                "unenrolled_reviewer",
                {"reviewer_principal": "shadow-unlisted-bot"},
                "PRINCIPAL_OR_CONTEXT_SEPARATION_VIOLATED",
            ),
            (
                "wildcard_enrolled_list",
                {"enrolled_principals": ("*",)},
                "INVALID_ENROLLED_PRINCIPALS",
            ),
            (
                "dict_enrolled_list",
                {"enrolled_principals": {"antigravity": True}},
                "INVALID_ENROLLED_PRINCIPALS",
            ),
            (
                "whitespace_enrolled_entry",
                {"enrolled_principals": ("antigravity", "  ")},
                "INVALID_ENROLLED_PRINCIPALS",
            ),
        ]
        for case_name, overrides, expected_reason in negative_cases:
            with self.subTest(negative_case=case_name):
                kwargs = self._valid_handoff_kwargs(op_repo)
                kwargs.update(overrides)
                res = evaluate_handoff_boundary(**kwargs)
                self.assertFalse(res.eligible)
                self.assertFalse(res.dispatch_permitted)
                self.assertEqual(res.max_tasks_permitted, 0)
                self.assertEqual(res.status, "HOLD")
                self.assertEqual(res.reason, expected_reason)
                self.assertFalse(res.dispatched)
                self.assertEqual(res.tasks_created, 0)
                self.assertEqual(res.spend_usd, 0)

    def test_EDR_10_1_missing_or_paused_route_records_blocked_handoff_without_dispatch_or_spend(
        self,
    ) -> None:
        """EDR-10.1: Missing workflow or paused/unavailable route yields HOLD with zero writes/spend."""
        # 1. Live repository audit: no duplicate or unreadable dispatcher workflow exists.
        live_duplicates, live_unreadable = _scan_workflows_for_duplicates(ROOT)
        self.assertEqual(live_unreadable, [], "Live workflows must be readable non-symlink UTF-8")
        self.assertEqual(
            live_duplicates,
            [],
            "No non-canonical workflow may duplicate spec-handoff dispatch",
        )

        # If .github/workflows/spec-handoff.yml is absent on the live checkout (current main state),
        # evaluating against ROOT must return an explicit HOLD blocked-handoff record.
        if not (ROOT / CANONICAL_HANDOFF_WORKFLOW_REL).is_file():
            live_blocked = evaluate_handoff_boundary(**self._valid_handoff_kwargs(ROOT))
            self.assertFalse(live_blocked.eligible)
            self.assertEqual(live_blocked.status, "HOLD")
            self.assertEqual(live_blocked.reason, "MISSING_HANDOFF_WORKFLOW")
            self.assertEqual(live_blocked.missing_workflow, CANONICAL_HANDOFF_WORKFLOW_REL)
            self.assertFalse(live_blocked.dispatched)
            self.assertEqual(live_blocked.tasks_created, 0)
            self.assertFalse(live_blocked.substitute_dispatcher_created)
            self.assertEqual(live_blocked.spend_usd, 0)

        # 2. Missing, empty, comment-only, and symlinked spec-handoff.yml all fail closed with HOLD.
        for wf_case, setup_kind, expected_reason in (
            ("missing_workflow", "missing", "MISSING_HANDOFF_WORKFLOW"),
            ("empty_0_byte_workflow", "empty", "MISSING_HANDOFF_WORKFLOW"),
            ("comment_only_workflow", "comment_only", "MISSING_HANDOFF_WORKFLOW"),
            ("symlink_workflow_file", "symlink_file", "UNREADABLE_WORKFLOW_FILE"),
            ("symlink_workflows_dir", "symlink_dir", "UNREADABLE_WORKFLOW_FILE"),
            ("non_utf8_workflow_file", "non_utf8", "UNREADABLE_WORKFLOW_FILE"),
        ):
            with self.subTest(workflow_integrity=wf_case), tempfile.TemporaryDirectory() as tdir:
                root = Path(tdir) / "repo"
                outside = Path(tdir) / "outside.yml"
                outside.write_text("name: Outside\n", encoding="utf-8")
                outside_dir = Path(tdir) / "outside_wf_dir"
                outside_dir.mkdir()
                (outside_dir / "spec-handoff.yml").write_text("name: Outside\n", encoding="utf-8")

                if setup_kind == "symlink_dir":
                    (root / ".github").mkdir(parents=True, exist_ok=True)
                    (root / ".github" / "workflows").symlink_to(outside_dir)
                else:
                    wf_dir = root / ".github" / "workflows"
                    wf_dir.mkdir(parents=True, exist_ok=True)
                    (wf_dir / "governance.yml").write_text("name: Gov\n", encoding="utf-8")
                    if setup_kind == "empty":
                        (wf_dir / "spec-handoff.yml").write_text("", encoding="utf-8")
                    elif setup_kind == "comment_only":
                        (wf_dir / "spec-handoff.yml").write_text("   # placeholder\n\n", encoding="utf-8")
                    elif setup_kind == "symlink_file":
                        (wf_dir / "spec-handoff.yml").symlink_to(outside)
                    elif setup_kind == "non_utf8":
                        (wf_dir / "spec-handoff.yml").write_text("name: OK\n", encoding="utf-8")
                        (wf_dir / "corrupt.yml").write_bytes(b"\xff\xfe\x00\x80")

                before = _snapshot_tree(root)
                blocked = evaluate_handoff_boundary(**self._valid_handoff_kwargs(root))
                after = _snapshot_tree(root)

                self.assertEqual(before, after, "Blocked handoff must not mutate files")
                self.assertFalse(blocked.eligible)
                self.assertEqual(blocked.status, "HOLD")
                self.assertEqual(blocked.reason, expected_reason)
                self.assertFalse(blocked.dispatched)
                self.assertEqual(blocked.tasks_created, 0)
                self.assertFalse(blocked.substitute_dispatcher_created)
                self.assertEqual(blocked.spend_usd, 0)

        # 3. Duplicate/substitute dispatcher workflows (.yml and .YAML; all 3 trigger signatures).
        for dup_name, dup_body in (
            ("substitute-pat.yml", "name: Sub\nenv:\n  TOKEN: ${{ secrets.CODEX_TRIGGER_PAT }}\n"),
            ("substitute-trigger.YAML", "name: Sub\nrun: echo '@" + "codex implement task'\n"),
            ("substitute-marker.yaml", "name: Sub\nrun: echo '<!-- spec-task: demo#1 -->'\n"),
        ):
            with self.subTest(duplicate_workflow=dup_name):
                dup_repo = self._make_operational_temp_repo()
                (dup_repo / ".github" / "workflows" / dup_name).write_text(
                    dup_body, encoding="utf-8"
                )
                dup_res = evaluate_handoff_boundary(**self._valid_handoff_kwargs(dup_repo))
                self.assertFalse(dup_res.eligible)
                self.assertEqual(dup_res.status, "HOLD")
                self.assertEqual(dup_res.reason, "DUPLICATE_HANDOFF_WORKFLOW")
                self.assertEqual(
                    dup_res.duplicate_workflows, (f".github/workflows/{dup_name}",)
                )
                self.assertFalse(dup_res.dispatched)
                self.assertEqual(dup_res.tasks_created, 0)
                self.assertEqual(dup_res.spend_usd, 0)

        # 4. Paused or unavailable route and unauthorized spend (including bool/negative/float).
        op_repo = self._make_operational_temp_repo()
        for case_name, overrides, expected_reason in (
            ("paused_route", {"route_status": "paused"}, "ROUTE_PAUSED"),
            ("unavailable_route", {"route_status": "unavailable"}, "ROUTE_UNAVAILABLE"),
            ("unknown_route_state", {"route_status": "unknown"}, "ROUTE_UNAVAILABLE"),
            ("paid_fallback_true", {"allow_paid_fallback": True}, "UNAUTHORIZED_SPEND_FORBIDDEN"),
            ("paid_fallback_truthy", {"allow_paid_fallback": 1}, "UNAUTHORIZED_SPEND_FORBIDDEN"),
            ("positive_spend", {"estimated_spend_usd": 5}, "UNAUTHORIZED_SPEND_FORBIDDEN"),
            ("negative_spend", {"estimated_spend_usd": -1}, "UNAUTHORIZED_SPEND_FORBIDDEN"),
            ("bool_spend", {"estimated_spend_usd": False}, "UNAUTHORIZED_SPEND_FORBIDDEN"),
            ("float_spend", {"estimated_spend_usd": 0.01}, "UNAUTHORIZED_SPEND_FORBIDDEN"),
        ):
            with self.subTest(route_block=case_name):
                before_op = _snapshot_tree(op_repo)
                kwargs = self._valid_handoff_kwargs(op_repo)
                kwargs.update(overrides)
                res = evaluate_handoff_boundary(**kwargs)
                after_op = _snapshot_tree(op_repo)
                self.assertEqual(before_op, after_op)
                self.assertFalse(res.eligible)
                self.assertEqual(res.status, "HOLD")
                self.assertEqual(res.reason, expected_reason)
                self.assertFalse(res.dispatched)
                self.assertEqual(res.tasks_created, 0)
                self.assertFalse(res.substitute_dispatcher_created)
                self.assertEqual(res.spend_usd, 0)

    def test_EDR_handoff_oracle_controls_reject_always_allow_and_always_hold(self) -> None:
        """EDR-06.1 / EDR-08.1 / EDR-09.1 / EDR-10.1: Naive always-allow or always-hold oracles fail."""
        op_repo = self._make_operational_temp_repo()
        positive_case = self._valid_handoff_kwargs(op_repo)
        negative_unmerged = dict(positive_case, human_merged=False)
        negative_same_actor = dict(
            positive_case, coder_principal="antigravity", reviewer_principal="antigravity"
        )
        with tempfile.TemporaryDirectory() as missing_dir:
            negative_missing_wf = self._valid_handoff_kwargs(Path(missing_dir))
            cases: tuple[tuple[str, dict[str, Any], bool], ...] = (
                ("positive_eligible", positive_case, True),
                ("negative_unmerged", negative_unmerged, False),
                ("negative_same_actor", negative_same_actor, False),
                ("negative_missing_wf", negative_missing_wf, False),
            )

            def _run_suite(fn: Any) -> list[str]:
                failures: list[str] = []
                for name, case_kwargs, expect_eligible in cases:
                    if bool(fn(**case_kwargs).eligible) is not expect_eligible:
                        failures.append(name)
                return failures

            def _always_allow(**kwargs: Any) -> HandoffBoundaryDecision:
                return HandoffBoundaryDecision(
                    eligible=True,
                    dispatch_permitted=True,
                    max_tasks_permitted=1,
                    status="ELIGIBLE_SINGLE_TASK",
                    reason="NAIVE_ALLOW",
                    spec_slug=str(kwargs["spec_slug"]),
                    source_revision=str(kwargs["source_revision"]),
                    task_id="7",
                )

            def _always_hold(**kwargs: Any) -> HandoffBoundaryDecision:
                return HandoffBoundaryDecision(
                    eligible=False,
                    dispatch_permitted=False,
                    max_tasks_permitted=0,
                    status="HOLD",
                    reason="NAIVE_HOLD",
                    spec_slug=str(kwargs["spec_slug"]),
                    source_revision=str(kwargs["source_revision"]),
                    task_id="7",
                )

            self.assertEqual(_run_suite(evaluate_handoff_boundary), [])
            self.assertEqual(
                _run_suite(_always_allow),
                ["negative_unmerged", "negative_same_actor", "negative_missing_wf"],
            )
            self.assertEqual(_run_suite(_always_hold), ["positive_eligible"])


if __name__ == "__main__":
    unittest.main()
