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
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS_DIR = ROOT / ".github" / "workflows"
GOVERNANCE_WORKFLOW_PATH = WORKFLOWS_DIR / "governance.yml"
ROLES_PATH = ROOT / "roles.yml"
DELEGATIONS_PATH = ROOT / "delegations.yml"
CANONICAL_HANDOFF_WORKFLOW_REL = ".github/workflows/spec-handoff.yml"

GIT_ISOLATION = {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull}
_STRIPPED_GIT_ENV_VARS = frozenset(
    {
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_COMMON_DIR",
        "GIT_CEILING_DIRECTORIES",
        "GIT_DISCOVERY_ACROSS_FILESYSTEM",
        "GIT_PREFIX",
        "GIT_NAMESPACE",
        "GIT_SUPER_PREFIX",
        "GIT_CONFIG",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_NOSYSTEM",
    }
)
KY_IDENTITY = ("KyPython", "179089861+KyPython@users.noreply.github.com")
CODER_IDENTITY = ("antigravity", "antigravity@users.noreply.github.com")

SAMPLE_SHA = "e836c305d7add5015bd3bd72317d3f47af94b11f"
DRIFTED_SHA = "1111111111111111111111111111111111111111"

_SHA_RE = re.compile(r"^[0-9a-f]{40}(?:[0-9a-f]{24})?$")
_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")
_TASK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_WORKFLOW_EVENT_RE = re.compile(r"^[a-z][a-z0-9_]*$")
_WILDCARD_RE = re.compile(r"[*?]")
_SPEC_TASK_MARKER_RE = re.compile(r"<!--\s*spec-task:\s*([^\s#]+)#([^\s]+)\s*-->")

_DUPLICATE_DISPATCHER_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("CODEX_TRIGGER_PAT", re.compile(r"\bCODEX_TRIGGER_PAT\b")),
    ("codex_implement_trigger", re.compile(r"@" + r"codex\s+implement\b", re.IGNORECASE)),
    ("spec_task_marker", re.compile(r"<!--\s*spec-task:")),
    (
        "direct_spec_handoff_dispatch",
        re.compile(
            r"\bgh\s+workflow\s+run\b.*?\bspec-handoff\.ya?ml\b"
            r"|/actions/workflows/spec-handoff\.ya?ml/dispatches\b"
        ),
    ),
)


def _strip_shell_comments(text: str) -> str:
    """Strip shell/YAML `#` comments quote-aware, joining backslash continuations.

    A `#` starts a comment only outside single/double quotes and only when at
    the start of the text or preceded by whitespace or shell separators. `#`
    inside quoted arguments (for example a multiline `--body '...'` holding a
    spec-task marker) is preserved. Backslash-newline outside single quotes is
    joined to a single space so split `gh workflow run \\` invocations match.
    """
    out: list[str] = []
    in_single = False
    in_double = False
    escaped = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if escaped:
            out.append(ch)
            escaped = False
            i += 1
            continue
        if ch == "\\" and not in_single:
            nxt = text[i + 1] if i + 1 < n else ""
            if nxt == "\n":
                out.append(" ")
                i += 2
                while i < n and text[i] in (" ", "\t"):
                    i += 1
                continue
            if nxt == "\r" and i + 2 < n and text[i + 2] == "\n":
                out.append(" ")
                i += 3
                while i < n and text[i] in (" ", "\t"):
                    i += 1
                continue
            escaped = True
            out.append(ch)
            i += 1
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            out.append(ch)
            i += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            out.append(ch)
            i += 1
            continue
        if ch == "#" and not in_single and not in_double:
            prev = text[i - 1] if i > 0 else "\n"
            if prev in (" ", "\t", "\n", ";", "&", "|", "(", "{", "<", ">", "`", "$"):
                while i < n and text[i] != "\n":
                    i += 1
                continue
            out.append(ch)
            i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _remove_quoted_spans(text: str) -> str:
    """Replace single/double-quoted spans with spaces (keeping newlines).

    Dispatch invocations inside quoted prose (for example
    `echo "Do not use gh workflow run spec-handoff.yml"`) must not flag as
    duplicate dispatchers, while markers inside quotes stay visible to the
    marker matcher which runs before this step.
    """
    out: list[str] = []
    in_single = False
    in_double = False
    escaped = False
    for ch in text:
        if escaped:
            out.append(" " if ch != "\n" else "\n")
            escaped = False
            continue
        if ch == "\\" and not in_single:
            escaped = True
            out.append(" ")
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            out.append(" ")
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            out.append(" ")
            continue
        if in_single or in_double:
            out.append(" " if ch != "\n" else "\n")
            continue
        out.append(ch)
    return "".join(out)


def _dispatch_matchable_text(executable_text: str) -> str:
    """Return de-quoted text for gh/REST dispatch matching (comments already stripped)."""
    return _remove_quoted_spans(_strip_shell_comments(executable_text))


_QUOTE_EXEMPT_DISPATCH_LABELS = frozenset({"direct_spec_handoff_dispatch"})
_QUOTED_SIGNAL_LABELS = frozenset(
    {"CODEX_TRIGGER_PAT", "codex_implement_trigger", "spec_task_marker"}
)


def _executable_contains_dispatch(executable_text: str) -> bool:
    """True when executable text holds a real (unquoted, uncommented) gh/REST dispatch.

    Secret/marker/codex signals (``CODEX_TRIGGER_PAT``, ``codex_implement_trigger``,
    ``spec_task_marker``) still match inside quotes via :func:`_executable_contains_marker`
    or raw-pattern checks, preserving existing fail-closed substitute-trigger coverage.
    """
    matchable = _dispatch_matchable_text(executable_text)
    for label, pattern in _DUPLICATE_DISPATCHER_PATTERNS:
        if label not in _QUOTE_EXEMPT_DISPATCH_LABELS:
            continue
        if pattern.search(matchable):
            return True
    return False


def _executable_contains_marker(executable_text: str) -> bool:
    """True when executable text holds a spec-task marker (quotes preserved)."""
    stripped = _strip_shell_comments(executable_text)
    marker_pat = dict(_DUPLICATE_DISPATCHER_PATTERNS).get("spec_task_marker")
    return bool(marker_pat is not None and marker_pat.search(stripped))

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


class _StrictYamlLoader(yaml.SafeLoader):
    """YAML SafeLoader that rejects duplicate mapping keys at every nesting level."""


def _construct_strict_mapping(
    loader: yaml.SafeLoader, node: yaml.MappingNode, deep: bool = False
) -> dict[Any, Any]:
    loader.flatten_mapping(node)
    mapping: dict[Any, Any] = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node, deep=True)
        try:
            hash(key)
        except TypeError as exc:
            raise ValueError(f"unhashable YAML mapping key: {key!r}") from exc
        if key in mapping:
            raise ValueError(f"duplicate YAML mapping key: {key!r}")
        mapping[key] = loader.construct_object(value_node, deep=deep)
    return mapping


_StrictYamlLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG,
    _construct_strict_mapping,
)


def _load_strict_yaml(text: str) -> Any:
    """Parse YAML safely while rejecting duplicate mapping keys and syntax errors."""
    try:
        return yaml.load(text, Loader=_StrictYamlLoader)
    except yaml.YAMLError as exc:
        raise ValueError(f"invalid YAML: {exc}") from exc


def _extract_workflow_executable_text(workflow_text: str) -> str:
    """Extract executable commands/references from a parsed workflow, preserving block scalars.

    Unlike naive ``#`` line stripping, this parses the YAML structure first so
    executable commands after ``#`` inside quoted strings in ``run: |`` blocks
    (for example ``echo " # note"; gh pr merge "$PR_NUMBER"``) are preserved.
    """
    doc = _load_strict_yaml(workflow_text)
    if not isinstance(doc, dict):
        raise TypeError("workflow YAML root must be a mapping")
    jobs = doc.get("jobs")
    if not isinstance(jobs, dict) or not jobs:
        raise ValueError("workflow YAML requires a non-empty jobs mapping")

    chunks: list[str] = []

    def _collect_mapping_values(mapping_obj: Any) -> None:
        if isinstance(mapping_obj, dict):
            for k, v in mapping_obj.items():
                chunks.append(str(k))
                if isinstance(v, (dict, list)):
                    _collect_mapping_values(v)
                elif v is not None:
                    chunks.append(str(v))
        elif isinstance(mapping_obj, list):
            for item in mapping_obj:
                _collect_mapping_values(item)

    _collect_mapping_values(doc.get("env"))

    for job_def in jobs.values():
        if not isinstance(job_def, dict):
            raise TypeError("each workflow job must be a mapping")
        if "uses" in job_def:
            chunks.append(str(job_def["uses"]))
        _collect_mapping_values(job_def.get("env"))
        _collect_mapping_values(job_def.get("with"))
        steps = job_def.get("steps")
        if isinstance(steps, list):
            for step in steps:
                if not isinstance(step, dict):
                    raise TypeError("each workflow step must be a mapping")
                if "uses" in step:
                    chunks.append(str(step["uses"]))
                _collect_mapping_values(step.get("env"))
                _collect_mapping_values(step.get("with"))
                run_body = step.get("run")
                if isinstance(run_body, str):
                    cleaned_run = _strip_shell_comments(run_body)
                    for cleaned_line in cleaned_run.splitlines():
                        if cleaned_line.strip():
                            chunks.append(cleaned_line)
    return "\n".join(chunks)


def _parse_role_identities(roles_text: str, role_name: str) -> list[str]:
    """Validate roles.yml strictly (rejecting duplicate or non-block identities) and return role list."""
    for raw_line in roles_text.splitlines():
        stripped = raw_line.lstrip()
        if not stripped or stripped.startswith("#"):
            continue
        # governance.yml parse_roles requires block `- item` lists under `identities:`.
        if re.match(r"^\s+identities:\s*[^\s#]", raw_line):
            raise ValueError("roles.yml identities must use block sequence syntax, not inline values")

    doc = _load_strict_yaml(roles_text)
    if not isinstance(doc, dict):
        raise TypeError("roles.yml root must be a mapping")
    roles_map = doc.get("roles")
    if not isinstance(roles_map, dict):
        raise TypeError("roles.yml requires a top-level roles mapping")
    role_data = roles_map.get(role_name)
    if not isinstance(role_data, dict):
        raise TypeError(f"roles.yml missing mapping for role {role_name!r}")
    raw_identities = role_data.get("identities")
    if not isinstance(raw_identities, list) or not raw_identities:
        raise ValueError(f"roles.{role_name}.identities must be a non-empty list")
    cleaned: list[str] = []
    for item in raw_identities:
        if not _is_clean_str(item) or _WILDCARD_RE.search(item):
            raise ValueError(f"invalid or wildcard identity in roles.{role_name}: {item!r}")
        cleaned.append(item)
    return cleaned


_DELEGATION_REQUIRED_FIELDS = (
    "identity",
    "repository",
    "issue",
    "spec_folders",
    "issued",
    "expires",
    "revoked",
)
_DELEGATION_MAX_DAYS = 30
_REPO_NAME_RE = re.compile(r"^[\w.-]+/[\w.-]+$")


def _parse_and_validate_delegations(text: str) -> dict[str, dict[str, Any]]:
    """Parse and validate delegations.yml structure and SAD-2 record invariants."""
    for raw_line in text.splitlines():
        stripped = raw_line.lstrip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("delegations:"):
            tail = re.sub(r"\s+#.*$", "", stripped[len("delegations:") :]).strip()
            if tail not in ("", "{}"):
                raise ValueError("delegations must be `{}` or a block mapping of record IDs")

    doc = _load_strict_yaml(text)
    if not isinstance(doc, dict):
        raise TypeError("delegations.yml root must be a mapping")
    if set(doc.keys()) != {"version", "delegations"}:
        raise ValueError("delegations.yml must contain exact top-level keys version and delegations")
    if type(doc["version"]) is not int or doc["version"] != 1:
        raise ValueError("delegations.yml version must be integer 1")
    recs = doc["delegations"]
    if not isinstance(recs, dict):
        raise TypeError("delegations must be a mapping")
    if not recs:
        return {}

    validated: dict[str, dict[str, Any]] = {}
    for rid, rec in recs.items():
        if not _is_clean_str(rid) or _WILDCARD_RE.search(rid):
            raise ValueError(f"invalid delegation record id: {rid!r}")
        if not isinstance(rec, dict) or any(not _is_clean_str(k) for k in rec):
            raise ValueError(f"delegation record {rid!r} must be a mapping with clean string keys")
        missing = [f for f in _DELEGATION_REQUIRED_FIELDS if f not in rec]
        if missing:
            raise ValueError(f"delegation record {rid!r} is missing {', '.join(missing)}")
        ident = rec["identity"]
        if not _is_clean_str(ident) or re.search(r"[*?\[\]]", ident.replace("[bot]", "")):
            raise ValueError(f"delegation record {rid!r} has invalid identity: {ident!r}")
        repo_val = rec["repository"]
        if not _is_clean_str(repo_val) or not _REPO_NAME_RE.fullmatch(repo_val):
            raise ValueError(f"delegation record {rid!r} has invalid repository: {repo_val!r}")
        issue_val = rec["issue"]
        if type(issue_val) is not int or issue_val <= 0:
            raise ValueError(f"delegation record {rid!r} issue must be a positive integer")
        folders = rec["spec_folders"]
        if (
            not isinstance(folders, list)
            or not folders
            or any(not _is_clean_str(f) or _WILDCARD_RE.search(f) for f in folders)
        ):
            raise ValueError(f"delegation record {rid!r} spec_folders must be exact non-empty paths")
        if type(rec["revoked"]) is not bool:
            raise ValueError(f"delegation record {rid!r} revoked must be a boolean")

        def _parse_iso_dt(raw_dt: Any, field_name: str) -> datetime:
            if isinstance(raw_dt, datetime):
                dt_obj = raw_dt
            elif _is_clean_str(raw_dt):
                try:
                    dt_obj = datetime.fromisoformat(raw_dt)
                except ValueError as exc:
                    raise ValueError(f"{field_name} is not valid ISO-8601") from exc
            else:
                raise ValueError(f"{field_name} must be an ISO-8601 timestamp")
            if dt_obj.tzinfo is None:
                raise ValueError(f"{field_name} requires an explicit timezone")
            return dt_obj

        issued_dt = _parse_iso_dt(rec["issued"], "issued")
        expires_dt = _parse_iso_dt(rec["expires"], "expires")
        if expires_dt <= issued_dt or expires_dt - issued_dt > timedelta(days=_DELEGATION_MAX_DAYS):
            raise ValueError(f"delegation record {rid!r} has out-of-bounds lifetime")
        validated[rid] = rec
    return validated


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


def _is_valid_workflow_trigger(trigger: Any) -> bool:
    """Validate GitHub Actions `on` trigger definitions (string, list, or mapping)."""
    if _is_clean_str(trigger):
        return bool(_WORKFLOW_EVENT_RE.fullmatch(trigger))
    if isinstance(trigger, list):
        return bool(trigger) and all(
            _is_clean_str(ev) and bool(_WORKFLOW_EVENT_RE.fullmatch(ev)) for ev in trigger
        )
    if isinstance(trigger, dict):
        if not trigger:
            return False
        for ev, cfg in trigger.items():
            if not (_is_clean_str(ev) and bool(_WORKFLOW_EVENT_RE.fullmatch(ev))):
                return False
            if ev == "schedule":
                if not (
                    isinstance(cfg, list)
                    and bool(cfg)
                    and all(
                        isinstance(item, dict)
                        and _is_clean_str(item.get("cron"))
                        for item in cfg
                    )
                ):
                    return False
                continue
            if not (cfg is None or isinstance(cfg, dict)):
                return False
        return True
    return False


def _is_valid_runs_on(runs_on: Any) -> bool:
    """Validate GitHub Actions `runs-on` forms (string, non-empty string list, or group/labels map)."""
    if _is_clean_str(runs_on):
        return True
    if isinstance(runs_on, list):
        return bool(runs_on) and all(_is_clean_str(item) for item in runs_on)
    if isinstance(runs_on, dict):
        if not runs_on or not set(runs_on.keys()).issubset({"group", "labels"}):
            return False
        if "group" in runs_on and not _is_clean_str(runs_on["group"]):
            return False
        if "labels" in runs_on:
            labels = runs_on["labels"]
            if not (
                _is_clean_str(labels)
                or (
                    isinstance(labels, list)
                    and bool(labels)
                    and all(_is_clean_str(item) for item in labels)
                )
            ):
                return False
        return True
    return False


def _classify_handoff_workflow(path: Path) -> str | None:
    """Validate canonical spec-handoff.yml structure.

    Returns ``None`` when valid, ``"MISSING_HANDOFF_WORKFLOW"`` when empty or
    comment-only, and ``"INVALID_HANDOFF_WORKFLOW"`` when document-only (``---``),
    malformed YAML (e.g. ``jobs: [``), or missing triggers/executable jobs.
    """
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return "UNREADABLE_WORKFLOW_FILE"
    if not _strip_shell_comments(text).strip():
        return "MISSING_HANDOFF_WORKFLOW"
    try:
        doc = _load_strict_yaml(text)
    except ValueError:
        return "INVALID_HANDOFF_WORKFLOW"
    if not isinstance(doc, dict):
        return "INVALID_HANDOFF_WORKFLOW"

    # YAML 1.1 parses bare `on:` as boolean True unless quoted; reject dual keys or invalid events.
    # NOTE: `True in doc` uses Python equality (1 == True, 1.0 == True), so an
    # integer/float `1:` key alone must not be mistaken for a boolean trigger.
    if "on" in doc and True in doc:
        return "INVALID_HANDOFF_WORKFLOW"
    if "on" in doc:
        trigger = doc["on"]
    else:
        bool_on_values = [v for k, v in doc.items() if type(k) is bool and k is True]
        trigger = bool_on_values[0] if bool_on_values else None
    if not _is_valid_workflow_trigger(trigger):
        return "INVALID_HANDOFF_WORKFLOW"

    jobs = doc.get("jobs")
    if not isinstance(jobs, dict) or not jobs:
        return "INVALID_HANDOFF_WORKFLOW"
    for job_id, job_def in jobs.items():
        if not _is_clean_str(job_id) or not isinstance(job_def, dict):
            return "INVALID_HANDOFF_WORKFLOW"
        reusable = job_def.get("uses")
        if reusable is not None:
            if not _is_clean_str(reusable):
                return "INVALID_HANDOFF_WORKFLOW"
            continue
        runs_on = job_def.get("runs-on")
        steps = job_def.get("steps")
        if not _is_valid_runs_on(runs_on):
            return "INVALID_HANDOFF_WORKFLOW"
        if not isinstance(steps, list) or not steps:
            return "INVALID_HANDOFF_WORKFLOW"
        for step in steps:
            if not isinstance(step, dict):
                return "INVALID_HANDOFF_WORKFLOW"
            has_run = isinstance(step.get("run"), str) and bool(step["run"].strip())
            has_uses = _is_clean_str(step.get("uses"))
            if not (has_run or has_uses):
                return "INVALID_HANDOFF_WORKFLOW"
    return None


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
        stripped = _strip_shell_comments(text)
        matchable = _remove_quoted_spans(stripped)
        has_quoted_signal = False
        for label, pattern in _DUPLICATE_DISPATCHER_PATTERNS:
            if label not in _QUOTED_SIGNAL_LABELS:
                continue
            if pattern.search(stripped):
                has_quoted_signal = True
                break
        has_dispatch = False
        for label, pattern in _DUPLICATE_DISPATCHER_PATTERNS:
            if label not in _QUOTE_EXEMPT_DISPATCH_LABELS:
                continue
            if pattern.search(matchable):
                has_dispatch = True
                break
        if has_quoted_signal or has_dispatch:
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
    if _has_symlink_ancestor(repo_root, workflow_path) or not workflow_path.is_file():
        return _hold(
            "MISSING_HANDOFF_WORKFLOW",
            missing_workflow=CANONICAL_HANDOFF_WORKFLOW_REL,
        )
    workflow_issue = _classify_handoff_workflow(workflow_path)
    if workflow_issue is not None:
        return _hold(
            workflow_issue,
            missing_workflow=(
                CANONICAL_HANDOFF_WORKFLOW_REL
                if workflow_issue == "MISSING_HANDOFF_WORKFLOW"
                else None
            ),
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


def _isolated_git_env(
    base_env: Mapping[str, str] | None = None, **overrides: str
) -> dict[str, str]:
    """Build a sanitized subprocess environment stripped of inherited Git repo selectors."""
    source = os.environ if base_env is None else base_env
    cleaned = {
        k: v
        for k, v in source.items()
        if k not in _STRIPPED_GIT_ENV_VARS
        and not k.startswith(("GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"))
    }
    cleaned.update(GIT_ISOLATION)
    cleaned.update(overrides)
    return cleaned


def _sh(cwd: Path, *args: str, env: Mapping[str, str] | None = None) -> str:
    merged_env = _isolated_git_env(env)
    proc = subprocess.run(
        args, cwd=cwd, check=True, capture_output=True, text=True, env=merged_env, timeout=30
    )
    return proc.stdout.strip()


def _snapshot_tree(root: Path) -> dict[str, tuple[Any, ...]]:
    entries: dict[str, tuple[Any, ...]] = {}
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).as_posix()
        mode = p.lstat().st_mode
        if p.is_symlink():
            entries[rel] = ("symlink", os.readlink(p), mode)
        elif p.is_dir():
            entries[rel] = ("dir", mode)
        else:
            entries[rel] = ("file", p.read_bytes(), mode)
    return entries


class TestEdrHandoffBoundary(unittest.TestCase):
    """EDR Task 7 boundary tests covering EDR-08.1, EDR-09.1, and EDR-10.1."""

    def _make_operational_temp_repo(self) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo_root = Path(tmp.name)
        wf = repo_root / CANONICAL_HANDOFF_WORKFLOW_REL
        wf.parent.mkdir(parents=True, exist_ok=True)
        wf.write_text(
            "name: Spec Merge Handoff\n"
            "on:\n"
            "  workflow_dispatch:\n"
            "jobs:\n"
            "  handoff:\n"
            "    runs-on: ubuntu-latest\n"
            "    steps:\n"
            "      - name: Placeholder step\n"
            "        run: echo handoff-ready\n",
            encoding="utf-8",
        )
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
        # 1. Verify live governance.yml executable content (preserving YAML block scalars)
        #    has no merge/auto-merge or handoff dispatch side effects.
        governance_text = GOVERNANCE_WORKFLOW_PATH.read_text(encoding="utf-8")
        governance_exec = _extract_workflow_executable_text(governance_text)
        for label, pattern in _FORBIDDEN_GOVERNANCE_MERGE_PATTERNS:
            with self.subTest(forbidden_governance_pattern=label):
                self.assertIsNone(
                    pattern.search(governance_exec),
                    f"governance.yml must not merge PRs ({label})",
                )
        for label, pattern in _DUPLICATE_DISPATCHER_PATTERNS:
            with self.subTest(governance_no_dispatch=label):
                self.assertIsNone(
                    pattern.search(governance_exec),
                    f"governance.yml must not dispatch handoff tasks ({label})",
                )

        # Negative control: `#` inside a quoted shell string in `run: |` MUST NOT hide `gh pr merge`.
        sneaky_workflow = (
            "name: Sneaky\n"
            "on: workflow_dispatch\n"
            "jobs:\n"
            "  sneaky:\n"
            "    runs-on: ubuntu-latest\n"
            "    steps:\n"
            "      - run: |\n"
            '          echo " # note"; gh pr merge "$PR_NUMBER"\n'
        )
        sneaky_exec = _extract_workflow_executable_text(sneaky_workflow)
        self.assertIsNotNone(
            dict(_FORBIDDEN_GOVERNANCE_MERGE_PATTERNS)["gh_pr_merge"].search(sneaky_exec),
            "Block-scalar extractor must preserve commands after quoted `#`",
        )

        # Negative/positive controls for direct `gh workflow run spec-handoff.yml` dispatch detection.
        direct_dispatch_wf = (
            "name: DirectDispatch\n"
            "on: workflow_dispatch\n"
            "jobs:\n"
            "  kick:\n"
            "    runs-on: ubuntu-latest\n"
            "    steps:\n"
            "      - run: gh workflow run spec-handoff.yml --ref main\n"
        )
        direct_dispatch_exec = _extract_workflow_executable_text(direct_dispatch_wf)
        self.assertTrue(
            _executable_contains_dispatch(direct_dispatch_exec),
            "Direct `gh workflow run spec-handoff.yml` must be flagged as handoff dispatch",
        )
        benign_prose_wf = (
            "name: BenignDocsCheck\n"
            "on: workflow_dispatch\n"
            "jobs:\n"
            "  docs:\n"
            "    runs-on: ubuntu-latest\n"
            "    steps:\n"
            '      - run: echo "Verified spec-handoff.yml remains absent on main"\n'
        )
        benign_prose_exec = _extract_workflow_executable_text(benign_prose_wf)
        self.assertFalse(
            _executable_contains_dispatch(benign_prose_exec),
            "Non-dispatch prose mentioning spec-handoff.yml must not be flagged",
        )

        # 2. Verify live roles.yml keeps approver strictly KyPython and rejects duplicate/flow keys.
        roles_text = ROLES_PATH.read_text(encoding="utf-8")
        self.assertEqual(_parse_role_identities(roles_text, "approver"), ["KyPython"])

        for bad_roles_case, bad_roles_doc in (
            (
                "duplicate_flow_identities_after_block",
                "version: 1\nroles:\n  approver:\n    identities:\n      - KyPython\n    identities: [other]\n",
            ),
            (
                "inline_flow_identities",
                "version: 1\nroles:\n  approver:\n    identities: [KyPython]\n",
            ),
            (
                "duplicate_block_identities",
                "version: 1\nroles:\n  approver:\n    identities:\n      - KyPython\n    identities:\n      - other\n",
            ),
            (
                "wildcard_approver",
                "version: 1\nroles:\n  approver:\n    identities:\n      - '*'\n",
            ),
        ):
            with self.subTest(bad_roles=bad_roles_case), self.assertRaises((ValueError, TypeError)):
                _parse_role_identities(bad_roles_doc, "approver")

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
            env_ky = _isolated_git_env(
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
            policy_env = _isolated_git_env(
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
            env_coder = _isolated_git_env(
                GIT_AUTHOR_NAME=CODER_IDENTITY[0],
                GIT_AUTHOR_EMAIL=CODER_IDENTITY[1],
                GIT_COMMITTER_NAME=CODER_IDENTITY[0],
                GIT_COMMITTER_EMAIL=CODER_IDENTITY[1],
            )
            _sh(repo, "git", "add", "-A", env=env_coder)
            _sh(repo, "git", "commit", "-q", "-m", "feat: premature code", env=env_coder)
            code_head = _sh(repo, "git", "rev-parse", "HEAD")

            code_policy_env = _isolated_git_env(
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
            post_merge_env = _isolated_git_env(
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

        # Verify delegations.yml on main parses and validates structurally (SAD-2), and malformed docs fail.
        parsed_delegations = _parse_and_validate_delegations(
            DELEGATIONS_PATH.read_text(encoding="utf-8")
        )
        self.assertIsInstance(parsed_delegations, dict)

        # Positive control: valid nonempty delegation record with optional `note` key (SAD design parity).
        valid_deleg_with_note = (
            "version: 1\n"
            "delegations:\n"
            "  edr-225-temp:\n"
            "    identity: Gemini Agent\n"
            "    repository: KyPython/ai-governance\n"
            "    issue: 225\n"
            "    spec_folders:\n"
            "      - specs/engineering-decision-retention\n"
            "    issued: 2026-12-21T00:00:00Z\n"
            "    expires: 2026-12-28T00:00:00Z\n"
            "    revoked: false\n"
            '    note: "Owner-approved temporary delegation for #225"\n'
        )
        parsed_with_note = _parse_and_validate_delegations(valid_deleg_with_note)
        self.assertIn("edr-225-temp", parsed_with_note)
        self.assertEqual(
            parsed_with_note["edr-225-temp"]["note"],
            "Owner-approved temporary delegation for #225",
        )

        for bad_deleg_case, bad_deleg_doc in (
            ("unclosed_flow_seq", "version: 1\ndelegations: [\n"),
            ("wrong_version", "version: 2\ndelegations: {}\n"),
            ("duplicate_delegations_key", "version: 1\ndelegations: {}\ndelegations: {}\n"),
            (
                "missing_required_expires",
                (
                    "version: 1\ndelegations:\n  d1:\n    identity: Gemini Agent\n"
                    "    repository: KyPython/ai-governance\n"
                    "    issue: 225\n    spec_folders:\n      - specs/edr\n"
                    "    issued: 2026-12-21T00:00:00Z\n    revoked: false\n"
                ),
            ),
            (
                "wildcard_identity_record",
                (
                    "version: 1\ndelegations:\n  d1:\n    identity: '*'\n"
                    "    repository: KyPython/ai-governance\n"
                    "    issue: 225\n    spec_folders:\n      - specs/edr\n"
                    "    issued: 2026-12-21T00:00:00Z\n"
                    "    expires: 2026-12-25T00:00:00Z\n    revoked: false\n"
                ),
            ),
        ):
            with self.subTest(bad_delegations=bad_deleg_case), self.assertRaises(
                (ValueError, TypeError)
            ):
                _parse_and_validate_delegations(bad_deleg_doc)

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

        # 2. Missing, empty, comment-only, document-only, malformed, jobless, and symlinked
        #    spec-handoff.yml all fail closed with HOLD.
        for wf_case, setup_kind, expected_reason in (
            ("missing_workflow", "missing", "MISSING_HANDOFF_WORKFLOW"),
            ("empty_0_byte_workflow", "empty", "MISSING_HANDOFF_WORKFLOW"),
            ("comment_only_workflow", "comment_only", "MISSING_HANDOFF_WORKFLOW"),
            ("document_marker_only_workflow", "doc_only", "INVALID_HANDOFF_WORKFLOW"),
            ("malformed_yaml_workflow", "malformed_yaml", "INVALID_HANDOFF_WORKFLOW"),
            ("unhashable_yaml_key_workflow", "unhashable_key", "INVALID_HANDOFF_WORKFLOW"),
            ("invalid_trigger_false_list_workflow", "invalid_on_false", "INVALID_HANDOFF_WORKFLOW"),
            ("invalid_runs_on_false_list_workflow", "invalid_runs_on_false", "INVALID_HANDOFF_WORKFLOW"),
            ("missing_jobs_section_workflow", "no_jobs", "INVALID_HANDOFF_WORKFLOW"),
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
                    elif setup_kind == "doc_only":
                        (wf_dir / "spec-handoff.yml").write_text("---\n", encoding="utf-8")
                    elif setup_kind == "malformed_yaml":
                        (wf_dir / "spec-handoff.yml").write_text("jobs: [\n", encoding="utf-8")
                    elif setup_kind == "unhashable_key":
                        (wf_dir / "spec-handoff.yml").write_text(
                            "? [a, b]\n: value\n", encoding="utf-8"
                        )
                    elif setup_kind == "invalid_on_false":
                        (wf_dir / "spec-handoff.yml").write_text(
                            "name: BadTrigger\n"
                            "on: [false]\n"
                            "jobs:\n"
                            "  handoff:\n"
                            "    runs-on: ubuntu-latest\n"
                            "    steps:\n"
                            "      - run: echo ok\n",
                            encoding="utf-8",
                        )
                    elif setup_kind == "invalid_runs_on_false":
                        (wf_dir / "spec-handoff.yml").write_text(
                            "name: BadRunsOn\n"
                            "on:\n"
                            "  workflow_dispatch:\n"
                            "jobs:\n"
                            "  handoff:\n"
                            "    runs-on: [false]\n"
                            "    steps:\n"
                            "      - run: echo ok\n",
                            encoding="utf-8",
                        )
                    elif setup_kind == "no_jobs":
                        (wf_dir / "spec-handoff.yml").write_text(
                            "name: No Jobs\non:\n  workflow_dispatch:\n", encoding="utf-8"
                        )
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

        # Positive control: valid runner-group mapping (`runs-on: {group: handoff-runners}`) is accepted.
        group_repo = self._make_operational_temp_repo()
        (group_repo / CANONICAL_HANDOFF_WORKFLOW_REL).write_text(
            "name: Spec Merge Handoff\n"
            "on:\n"
            "  workflow_dispatch:\n"
            "jobs:\n"
            "  handoff:\n"
            "    runs-on:\n"
            "      group: handoff-runners\n"
            "      labels:\n"
            "        - ubuntu-latest\n"
            "    steps:\n"
            "      - name: Placeholder step\n"
            "        run: echo handoff-ready\n",
            encoding="utf-8",
        )
        group_res = evaluate_handoff_boundary(**self._valid_handoff_kwargs(group_repo))
        self.assertTrue(group_res.eligible, f"Expected runner-group runs-on to pass: {group_res}")
        self.assertEqual(group_res.status, "ELIGIBLE_SINGLE_TASK")

        # 3. Duplicate/substitute dispatcher workflows (.yml and .YAML; all 4 trigger signatures).
        for dup_name, dup_body in (
            ("substitute-pat.yml", "name: Sub\nenv:\n  TOKEN: ${{ secrets.CODEX_TRIGGER_PAT }}\n"),
            ("substitute-trigger.YAML", "name: Sub\nrun: echo '@" + "codex implement task'\n"),
            ("substitute-marker.yaml", "name: Sub\nrun: echo '<!-- spec-task: demo#1 -->'\n"),
            (
                "substitute-direct-dispatch.yml",
                (
                    "name: Sub\njobs:\n  kick:\n    runs-on: ubuntu-latest\n"
                    "    steps:\n      - run: gh workflow run spec-handoff.yml\n"
                ),
            ),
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

        # Benign workflow mentioning spec-handoff.yml in prose/comments must not trigger DUPLICATE_HANDOFF_WORKFLOW.
        benign_dup_repo = self._make_operational_temp_repo()
        (benign_dup_repo / ".github" / "workflows" / "docs-audit.yml").write_text(
            "# Note: gh workflow run spec-handoff.yml is forbidden outside canonical workflow\n"
            "name: DocsAudit\n"
            "on: workflow_dispatch\n"
            "jobs:\n"
            "  audit:\n"
            "    runs-on: ubuntu-latest\n"
            "    steps:\n"
            '      - run: echo "Checked spec-handoff.yml reference in docs"\n',
            encoding="utf-8",
        )
        benign_dup_res = evaluate_handoff_boundary(**self._valid_handoff_kwargs(benign_dup_repo))
        self.assertTrue(benign_dup_res.eligible)
        self.assertEqual(benign_dup_res.duplicate_workflows, ())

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

    def test_EDR_08_1_10_1_git_selector_isolation_and_snapshot_completeness(self) -> None:
        """EDR-08.1 / EDR-10.1: Subprocess Git selectors are stripped and tree snapshots cover dirs/symlinks/modes."""
        # 1. Inherited GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE must never redirect temp-repo operations
        #    onto an external checkout.
        with (
            tempfile.TemporaryDirectory() as canary_tmp,
            tempfile.TemporaryDirectory() as work_tmp,
        ):
            canary = Path(canary_tmp)
            work = Path(work_tmp)
            _sh(canary, "git", "init", "-q", "-b", "main")
            (canary / "canary.txt").write_text("untouched\n", encoding="utf-8")
            canary_env = _isolated_git_env(
                GIT_AUTHOR_NAME=KY_IDENTITY[0],
                GIT_AUTHOR_EMAIL=KY_IDENTITY[1],
                GIT_COMMITTER_NAME=KY_IDENTITY[0],
                GIT_COMMITTER_EMAIL=KY_IDENTITY[1],
            )
            _sh(canary, "git", "add", "canary.txt", env=canary_env)
            _sh(canary, "git", "commit", "-q", "-m", "canary-init", env=canary_env)
            canary_head_before = _sh(canary, "git", "rev-parse", "HEAD")

            poisoned_selectors = {
                "GIT_DIR": str(canary / ".git"),
                "GIT_WORK_TREE": str(canary),
                "GIT_INDEX_FILE": str(canary / ".git" / "index"),
            }
            saved = {k: os.environ.get(k) for k in poisoned_selectors}
            try:
                os.environ.update(poisoned_selectors)
                _sh(work, "git", "init", "-q", "-b", "main")
                (work / "work.txt").write_text("isolated\n", encoding="utf-8")
                _sh(work, "git", "add", "-A")
                _sh(
                    work,
                    "git",
                    "-c",
                    f"user.name={CODER_IDENTITY[0]}",
                    "-c",
                    f"user.email={CODER_IDENTITY[1]}",
                    "commit",
                    "-q",
                    "-m",
                    "work-init",
                )
            finally:
                for k, old_v in saved.items():
                    if old_v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = old_v

            canary_head_after = _sh(canary, "git", "rev-parse", "HEAD")
            canary_status = _sh(canary, "git", "status", "--porcelain")
            self.assertEqual(canary_head_before, canary_head_after)
            self.assertEqual(canary_status, "")
            self.assertFalse((canary / "work.txt").exists())

        # 2. _snapshot_tree must detect empty directories, symlinks/retargeting, and file mode changes.
        with tempfile.TemporaryDirectory() as snap_tmp:
            root = Path(snap_tmp)
            sample = root / "file.txt"
            sample.write_text("hello\n", encoding="utf-8")
            sample.chmod(0o644)

            base_snap = _snapshot_tree(root)

            sample.chmod(0o755)
            mode_snap = _snapshot_tree(root)
            self.assertNotEqual(base_snap, mode_snap, "chmod must change _snapshot_tree")

            (root / "empty_dir").mkdir()
            dir_snap = _snapshot_tree(root)
            self.assertNotEqual(mode_snap, dir_snap, "empty dir must change _snapshot_tree")

            link = root / "link.txt"
            link.symlink_to("file.txt")
            link_snap = _snapshot_tree(root)
            self.assertNotEqual(dir_snap, link_snap, "new symlink must change _snapshot_tree")

            link.unlink()
            link.symlink_to("dangling-target.txt")
            retargeted_snap = _snapshot_tree(root)
            self.assertNotEqual(
                link_snap, retargeted_snap, "retargeted/dangling symlink must change _snapshot_tree"
            )

    def test_EDR_review_hardening_coderabbit_minors(self) -> None:
        """EDR-08.1/EDR-10.1: CodeRabbit review hardening (continuations, comments, triggers)."""
        # 1. Backslash-continued dispatch invocations must flag (both arg orders).
        for continued_run in (
            "gh workflow run \\\n  spec-handoff.yml --ref main",
            "gh workflow run \\\n  --ref main spec-handoff.yml",
        ):
            with self.subTest(continued=continued_run[:24]):
                indented = continued_run.replace("\n", "\n          ")
                wf = (
                    "name: X\non: workflow_dispatch\njobs:\n  a:\n"
                    "    runs-on: ubuntu-latest\n    steps:\n"
                    f"      - run: |\n          {indented}\n"
                )
                exe = _extract_workflow_executable_text(wf)
                self.assertTrue(
                    _executable_contains_dispatch(exe),
                    "split dispatch must flag",
                )

        # 2. YAML comments and quoted prose must not flag.
        for harmless_run in (
            "echo ok # gh workflow run spec-handoff.yml",
            'echo "Do not use gh workflow run spec-handoff.yml"',
        ):
            with self.subTest(harmless=harmless_run[:20]):
                wf = (
                    "name: X\non: workflow_dispatch\njobs:\n  a:\n"
                    "    runs-on: ubuntu-latest\n    steps:\n"
                    f"      - run: {harmless_run}\n"
                )
                exe = _extract_workflow_executable_text(wf)
                self.assertFalse(
                    _executable_contains_dispatch(exe),
                    "comment/prose must not flag",
                )

        # 3. Required schedule list shape (HANDOFF-1.2) must validate; malformed stays invalid.
        with self.subTest(case="schedule-list"):
            self.assertTrue(
                _is_valid_workflow_trigger(
                    {"schedule": [{"cron": "0 * * * *"}], "workflow_dispatch": None}
                )
            )
        with self.subTest(case="schedule-malformed"):
            self.assertFalse(_is_valid_workflow_trigger({"schedule": [{"bad": 1}]}))
            self.assertFalse(_is_valid_workflow_trigger({"schedule": "0 * * * *"}))

        # 4. Integer/float `1:` keys must not select a trigger; bare `on:` still works.
        with self.subTest(case="int-key"):
            doc: dict[Any, Any] = {1: "workflow_dispatch"}
            trigger = (
                doc["on"]
                if "on" in doc
                else next(
                    (v for k, v in doc.items() if type(k) is bool and k is True),
                    None,
                )
            )
            self.assertIsNone(trigger)
            self.assertFalse(_is_valid_workflow_trigger(trigger))
        with self.subTest(case="bare-on"):
            bare = _load_strict_yaml("on:\n  workflow_dispatch:\n")
            trigger = (
                bare["on"]
                if "on" in bare
                else next(
                    (v for k, v in bare.items() if type(k) is bool and k is True),
                    None,
                )
            )
            self.assertTrue(_is_valid_workflow_trigger(trigger))

        # 5. Marker inside a multiline quoted `--body` must survive comment filtering.
        with self.subTest(case="quoted-marker"):
            wf = (
                "name: X\non: workflow_dispatch\njobs:\n  a:\n"
                "    runs-on: ubuntu-latest\n    steps:\n      - run: |\n"
                "          gh issue create --title task --body '\n"
                "          # <!-- spec-task: demo#1 -->\n"
                "          '\n"
            )
            exe = _extract_workflow_executable_text(wf)
            self.assertTrue(_executable_contains_marker(exe))


if __name__ == "__main__":
    unittest.main()
