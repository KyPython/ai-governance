"""Identity-claim separation and provenance semantics (EDR Task 6).

Implements the unprotected provenance verification helper for Requirement Group 6
(``EDR-ID-01.1`` through ``EDR-ID-07.1``) of
``specs/engineering-decision-retention/requirements.md``, reconciled with:

- ``specs/agent-identity-vault`` (``AIV``): reuses RFC 8032 Ed25519 primitives
  from ``agent_vault.token`` with strict domain separation and canonical
  encoding checks so AIV grant tokens, EDR provenance receipts, and OSA owner
  approvals never cross-verify.
- ``specs/owner-signed-stage-approval`` (``OSA``): enforces ``B1`` fail-closed
  ``HOLD`` (``UNVERIFIABLE_APPROVER``) when no non-agent-forgeable owner signing
  channel is available, verifies signed OSA records cryptographically against
  pinned owner keys, and rejects ``KyPython`` commits, comments, PR metadata,
  model assertions, AIV tokens, and agent-held PATs as substitutes.
- ``specs/spec-author-delegation-check`` (``SAD``): keeps unauthenticated
  alternate models restricted to truthfully attributed ``AI-DRAFT — NOT APPROVED``
  files outside protected paths, and supports standing vs delegated spec-author
  separation.

This module uses Python standard library primitives plus
``agent_vault.token.{ed25519_sign,ed25519_verify}`` only. Protected
``completion-gate/`` integration is deferred to gated Task 8 per owner
decision D3.
"""

import base64
import hashlib
import hmac
import json
import posixpath
import re
import time
import unicodedata
from collections.abc import Collection, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, TypeGuard

from agent_vault.token import (
    ed25519_sign,
    ed25519_verify,
)

#: Domain-separation prefix for EDR provenance receipts (EDR-ID-03.1).
RECEIPT_DOMAIN_PREFIX = b"edr-provenance-receipt@v1\n"

#: Domain-separation prefix for OSA owner approvals (EDR-ID-04.1, OSA-2.1).
OSA_APPROVAL_DOMAIN_PREFIX = b"ai-governance-stage-approval@v1\n"

#: Maximum allowed lifetime for provenance receipts / approvals (30 days).
MAX_TTL_SECONDS = 30 * 24 * 60 * 60

#: Allowed provenance tiers for gate and evaluation evidence (EDR-ID-05.1).
PROVENANCE_TIERS = frozenset({"DECLARED", "OBSERVED", "VERIFIED"})

_TIER_RANK: dict[str, int] = {
    "DECLARED": 0,
    "OBSERVED": 1,
    "VERIFIED": 2,
}

#: Required evidence fields that must carry explicit provenance tags (EDR-ID-05.1).
REQUIRED_EVIDENCE_FIELDS: tuple[str, ...] = (
    "agent_identity",
    "credential_grant",
    "code_provenance",
)

#: Maximum permitted provenance tier per verification check kind (EDR-ID-05.1).
CHECK_KIND_MAX_TIER: dict[str, str] = {
    "self_report": "DECLARED",
    "model_prose": "DECLARED",
    "syntactic_ears": "OBSERVED",
    "subprocess_exit_0": "OBSERVED",
    "git_metadata": "OBSERVED",
    "trusted_control_plane": "VERIFIED",
    "cryptographic_verifier": "VERIFIED",
    "independent_semantic_verifier": "VERIFIED",
}

#: Allowed check kinds that may certify ``VERIFIED`` per required field (EDR-ID-05.1).
_FIELD_VERIFIED_CHECK_KINDS: dict[str, frozenset[str]] = {
    "agent_identity": frozenset({"trusted_control_plane", "cryptographic_verifier"}),
    "credential_grant": frozenset({"cryptographic_verifier", "trusted_control_plane"}),
    "code_provenance": frozenset(
        {
            "independent_semantic_verifier",
            "trusted_control_plane",
            "cryptographic_verifier",
        }
    ),
}

#: Independently trusted provenance source kinds (EDR-ID-02.1).
TRUSTED_PROVENANCE_SOURCES = frozenset(
    {
        "control_plane_signed",
        "authenticated_publisher",
    }
)

#: Explicitly untrusted provenance source kinds (EDR-ID-02.1).
UNTRUSTED_PROVENANCE_SOURCES = frozenset(
    {
        "model_prose",
        "caller_execution_id",
        "execution_id",
        "pr_label",
        "branch_name",
        "commit_author_email",
        "commit_author",
        "commit_email",
        "shared_owner_pat",
    }
)

#: Verifier source tokens that can never substantiate OBSERVED or VERIFIED claims.
_UNTRUSTED_VERIFIER_SOURCES = UNTRUSTED_PROVENANCE_SOURCES | frozenset(
    {"self", "self_report", "model", "agent_prose", "transcript"}
)

#: Substitutes forbidden for owner authorization (EDR-ID-04.1).
FORBIDDEN_OWNER_AUTH_SUBSTITUTES = frozenset(
    {
        "kypython_commit",
        "kypython_pr",
        "kypython_comment",
        "github_comment",
        "pr_author",
        "pr_body",
        "pr_label",
        "commit_signature",
        "model_assertion",
        "agent_held_pat",
        "shared_owner_pat",
        "aiv_vault_token",
        "chat_message",
    }
)

_RECEIPT_BOUND_FIELDS: tuple[str, ...] = (
    "run_id",
    "principal",
    "repository",
    "issue",
    "task_id",
    "phase",
    "source_revision",
    "artifact_digest",
    "target",
    "operation",
)

_RECEIPT_STRING_FIELDS: tuple[str, ...] = (
    "issuer",
    "run_id",
    "principal",
    "repository",
    "task_id",
    "phase",
    "source_revision",
    "artifact_digest",
    "target",
    "operation",
    "nonce",
)

_RECEIPT_INT_FIELDS: tuple[str, ...] = (
    "issue",
    "issued_at",
    "expires_at",
)

_RECEIPT_ALL_PAYLOAD_FIELDS = frozenset((*_RECEIPT_STRING_FIELDS, *_RECEIPT_INT_FIELDS))
_RECEIPT_ALLOWED_BINDING_KEYS = frozenset(_RECEIPT_BOUND_FIELDS)

_OSA_REQUIRED_STRING_FIELDS: tuple[str, ...] = (
    "purpose",
    "repository",
    "spec_sha",
    "stage",
    "decision",
    "nonce",
)

_OSA_OPTIONAL_STRING_FIELDS: tuple[str, ...] = (
    "record_id",
    "task_id",
)

_OSA_REQUIRED_INT_FIELDS: tuple[str, ...] = (
    "version",
    "issue",
)

_OSA_TIMESTAMP_FIELDS: tuple[str, ...] = (
    "issued_at",
    "expires_at",
)

_OSA_REQUIRED_PAYLOAD_FIELDS = frozenset(
    (
        *_OSA_REQUIRED_STRING_FIELDS,
        *_OSA_REQUIRED_INT_FIELDS,
        *_OSA_TIMESTAMP_FIELDS,
        "permitted",
    )
)

_OSA_ALL_PAYLOAD_FIELDS = frozenset(
    (*_OSA_REQUIRED_PAYLOAD_FIELDS, *_OSA_OPTIONAL_STRING_FIELDS)
)

_OSA_RFC3339_UTC_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
_OSA_OP_RE = re.compile(r"^[a-z][a-z0-9_-]*$")

_PROTECTED_DIR_PREFIXES: tuple[str, ...] = (
    "specs",
    ".kiro",
    ".github",
    ".git",
    ".husky",
    ".claude",
    ".cursor",
    "learner-workspace",
    "completion-gate",
)

_SPEC_DIR_PREFIXES: tuple[str, ...] = (
    "specs",
    ".kiro/specs",
)

_PROTECTED_BASENAMES = frozenset(
    {
        "roles.yml",
        "delegations.yml",
        "codeowners",
        "claude.md",
        "agents.md",
    }
)

_AGENTS_VARIANT_RE = re.compile(r"^agents\.[a-z0-9._-]+\.md$")
_SPEC_SLUG_RE = re.compile(r"^[a-z0-9_-][a-z0-9._-]*$")
_OSA_STAGES = frozenset({"G0", "G1", "G2", "G3", "G4", "G5", "G6"})
_BASE64URL_64B_RE = re.compile(r"^[A-Za-z0-9_-]{86}$")
_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_SHA_RE = re.compile(r"^[0-9a-f]{40}(?:[0-9a-f]{24})?$")
_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
_DRAFT_BANNER_RE = re.compile(
    r"^\s*ai-draft\s*(?:—|--|-|:)\s*not\s+(?:owner-)?approved\b", re.IGNORECASE
)
_WILDCARD_RE = re.compile(r"[*?]")

# Ed25519 curve constants for RFC 8032 §5.1.3 canonical encoding pre-checks.
_ED25519_Q = 2**255 - 19
_ED25519_L = 2**252 + 27742317777372353535851937790883648493


def _is_utf8_str(value: Any) -> TypeGuard[str]:
    if type(value) is not str:
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def _has_control_or_invisible_chars(text: str) -> bool:
    for ch in text:
        code = ord(ch)
        if code < 0x20 or code == 0x7F:
            return True
        if unicodedata.category(ch) in ("Cc", "Cf", "Cs"):
            return True
    return False


def _is_non_empty_str(value: Any) -> TypeGuard[str]:
    return _is_utf8_str(value) and bool(value.strip())


def _is_clean_field_str(value: Any) -> TypeGuard[str]:
    return (
        _is_non_empty_str(value)
        and value == value.strip()
        and not _has_control_or_invisible_chars(value)
    )


def _is_strict_int(value: Any) -> bool:
    return type(value) is int


def _const_time_str_eq(left: Any, right: Any) -> bool:
    if not (_is_utf8_str(left) and _is_utf8_str(right)):
        return False
    return hmac.compare_digest(left.encode("utf-8"), right.encode("utf-8"))


_MAX_PATH_SEGMENTS = 128


def _reject_json_constant(token: str) -> Any:
    raise ValueError(f"non-finite JSON constant not allowed: {token}")


def _canonical_json_bytes(obj: Mapping[str, Any]) -> bytes:
    return json.dumps(
        obj,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode_ed25519_sig(segment: Any) -> bytes:
    """Strictly decode a canonical, unpadded 64-byte base64url Ed25519 signature."""
    if type(segment) is not str or not _BASE64URL_64B_RE.fullmatch(segment):
        raise ValueError("signature must be a canonical 86-char unpadded base64url string")
    raw = (segment + "==").encode("ascii")
    decoded = base64.urlsafe_b64decode(raw)
    if len(decoded) != 64 or _b64url_encode(decoded) != segment:
        raise ValueError("non-canonical base64url signature encoding")
    return decoded


def _is_canonical_ed25519_point_bytes(encoded: bytes) -> bool:
    """Reject non-canonical Ed25519 point encodings (y >= Q or x==0 with sign==1)."""
    if len(encoded) != 32:
        return False
    val = int.from_bytes(encoded, "little")
    y = val & ((1 << 255) - 1)
    sign = (val >> 255) & 1
    if y >= _ED25519_Q:
        return False
    # For y == 1 or y == Q - 1, x == 0; RFC 8032 forbids sign bit 1 when x == 0.
    return not (y in (1, _ED25519_Q - 1) and sign == 1)


def _ed25519_verify_strict(public_key: bytes, message: bytes, signature: bytes) -> bool:
    """Verify Ed25519 with canonical point/scalar pre-checks (RFC 8032 §5.1.3)."""
    if len(public_key) != 32 or len(signature) != 64:
        return False
    if not _is_canonical_ed25519_point_bytes(public_key):
        return False
    if not _is_canonical_ed25519_point_bytes(signature[:32]):
        return False
    scalar_s = int.from_bytes(signature[32:], "little")
    if scalar_s >= _ED25519_L:
        return False
    return ed25519_verify(public_key, message, signature)


def _is_safe_string_collection(values: Any) -> bool:
    if isinstance(values, (str, bytes, bytearray, Mapping)) or not isinstance(values, Collection):
        return False
    return all(_is_utf8_str(item) for item in values)


def _normalize_posix_relative_path(target_path: Any) -> str | None:
    """Return strict case-preserving forward-slash POSIX relative path, or None if unsafe."""
    if not _is_non_empty_str(target_path):
        return None
    if _has_control_or_invisible_chars(target_path):
        return None
    if target_path != target_path.strip():
        return None
    if "\\" in target_path or target_path.startswith(("/", "~")) or target_path.endswith("/"):
        return None
    segments = target_path.split("/")
    if not segments or len(segments) > _MAX_PATH_SEGMENTS:
        return None
    if ":" in segments[0]:
        return None
    for seg in segments:
        if seg in ("", ".", ".."):
            return None
        if seg != seg.strip():
            return None
        if any(unicodedata.category(ch) == "Zs" for ch in seg):
            return None
        if seg.endswith("."):
            return None
    return target_path


def _normalize_relative_path(target_path: Any) -> str | None:
    """Return normalized lowercase POSIX relative path, or None if unsafe."""
    if not _is_non_empty_str(target_path):
        return None
    if _has_control_or_invisible_chars(target_path):
        return None
    if target_path != target_path.strip():
        return None
    unified = target_path.replace("\\", "/")
    if unified.startswith(("/", "~")):
        return None
    first_segment = unified.split("/")[0]
    if ":" in first_segment:
        return None
    raw_segments = [seg for seg in unified.split("/") if seg]
    if not raw_segments:
        return None
    for seg in raw_segments:
        if seg == "..":
            return None
        if seg != "." and seg != seg.strip():
            return None
        if any(unicodedata.category(ch) == "Zs" and ch != " " for ch in seg):
            return None
        if seg not in (".", "..") and seg.endswith("."):
            return None
    normalized = posixpath.normpath(unified).lower()
    while normalized.startswith("./"):
        normalized = normalized[2:]
    if not normalized or normalized == "." or normalized.startswith(".."):
        return None
    return normalized


def _is_protected_or_unsafe_path(target_path: Any) -> bool:
    normalized = _normalize_relative_path(target_path)
    if normalized is None:
        return True
    segments = normalized.split("/")
    basename = segments[-1]
    if basename in _PROTECTED_BASENAMES or _AGENTS_VARIANT_RE.fullmatch(basename):
        return True
    for prefix in _PROTECTED_DIR_PREFIXES:
        if normalized == prefix or normalized.startswith(prefix + "/"):
            return True
    return False


def _is_valid_spec_target_path(target_path: Any) -> bool:
    """Verify target is a safe case-sensitive POSIX file under specs/<slug>/ or .kiro/specs/<slug>/."""
    normalized = _normalize_posix_relative_path(target_path)
    if normalized is None:
        return False
    segments = normalized.split("/")
    basename_lower = segments[-1].lower()
    if (
        basename_lower in _PROTECTED_BASENAMES
        or basename_lower == "completion-contract.json"
        or _AGENTS_VARIANT_RE.fullmatch(basename_lower)
    ):
        return False
    for prefix in _SPEC_DIR_PREFIXES:
        if normalized.startswith(prefix + "/"):
            rest = normalized[len(prefix) + 1 :]
            rest_parts = rest.split("/")
            # Must be <spec_dir>/<valid-slug>/<file...> with no dot-prefixed segments
            if (
                len(rest_parts) >= 2
                and _SPEC_SLUG_RE.fullmatch(rest_parts[0])
                and all(part and not part.startswith(".") for part in rest_parts)
            ):
                return True
    return False


def _normalize_impersonation_text(text: str) -> str:
    nfkc = unicodedata.normalize("NFKC", text)
    filtered = "".join(
        ch for ch in nfkc if unicodedata.category(ch) not in ("Cc", "Cf", "Cs", "Mn")
    )
    return filtered.casefold()


def _contains_impersonation(text: str) -> bool:
    folded = _normalize_impersonation_text(text)
    tokens = [tok for tok in re.split(r"[^a-z0-9]+", folded) if tok]
    if any(tok in ("kiro", "kypython") for tok in tokens):
        return True
    return "kiro" in folded or "kypython" in folded


def _validate_receipt_payload(payload: Any) -> str | None:
    if not isinstance(payload, Mapping):
        return "receipt payload must be a JSON object"
    if set(payload.keys()) != _RECEIPT_ALL_PAYLOAD_FIELDS:
        return "receipt payload keys do not match exact schema"
    for field in _RECEIPT_STRING_FIELDS:
        if not _is_clean_field_str(payload[field]):
            return f"missing or invalid string field: {field}"
    for field in _RECEIPT_INT_FIELDS:
        if not _is_strict_int(payload[field]):
            return f"missing or invalid integer field: {field}"
    if payload["issue"] <= 0:
        return "issue must be a positive integer"
    if payload["issued_at"] <= 0:
        return "issued_at must be a positive Unix timestamp"
    if payload["expires_at"] <= payload["issued_at"]:
        return "expires_at must be greater than issued_at"
    if payload["expires_at"] - payload["issued_at"] > MAX_TTL_SECONDS:
        return "receipt lifetime exceeds maximum allowed TTL"
    if not _REPO_RE.fullmatch(payload["repository"]):
        return "repository must match owner/name"
    if not _SHA_RE.fullmatch(payload["source_revision"]):
        return "source_revision must be a full lowercase hex commit SHA"
    if not _DIGEST_RE.fullmatch(payload["artifact_digest"]):
        return "artifact_digest must be sha256:<64 lowercase hex>"
    if _normalize_relative_path(payload["target"]) is None:
        return "target must be a safe relative path"
    return None


def _parse_osa_timestamp(value: Any) -> int | None:
    if _is_strict_int(value):
        return value if value > 0 else None
    if _is_utf8_str(value) and _OSA_RFC3339_UTC_RE.fullmatch(value):
        try:
            dt = datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(
                tzinfo=UTC
            )
        except ValueError:
            return None
        ts = int(dt.timestamp())
        return ts if ts > 0 else None
    return None


def _validate_osa_path_glob(pattern: Any) -> str | None:
    if not _is_clean_field_str(pattern):
        return "permitted path glob must be a clean non-empty string"
    if "\\" in pattern or pattern.startswith("/") or pattern.endswith("/"):
        return "permitted path glob must be a clean relative POSIX path"
    if any(unicodedata.category(ch) == "Zs" for ch in pattern):
        return "permitted path glob must not contain whitespace"
    segments = pattern.split("/")
    if len(segments) > _MAX_PATH_SEGMENTS:
        return "permitted path glob exceeds maximum path depth"
    if any(seg in ("", ".", "..") for seg in segments):
        return "permitted path glob must not contain empty, '.', or '..' segments"
    if "*" in segments[0] or "?" in segments[0]:
        return "permitted path glob must start with a concrete non-wildcard path segment"
    for seg in segments:
        if seg != "**" and "**" in seg:
            return "permitted path glob '**' must occupy an entire path segment"
    return None


def _match_glob_segment(path_seg: str, glob_seg: str) -> bool:
    """Iterative wildcard matcher for a single path segment (guaranteed non-exponential)."""
    pi = 0
    gi = 0
    star_gi = -1
    star_pi = 0
    p_len = len(path_seg)
    g_len = len(glob_seg)
    while pi < p_len:
        if gi < g_len and (glob_seg[gi] == "?" or glob_seg[gi] == path_seg[pi]):
            pi += 1
            gi += 1
        elif gi < g_len and glob_seg[gi] == "*":
            star_gi = gi
            star_pi = pi
            gi += 1
        elif star_gi != -1:
            gi = star_gi + 1
            star_pi += 1
            pi = star_pi
        else:
            return False
    while gi < g_len and glob_seg[gi] == "*":
        gi += 1
    return gi == g_len


def _match_path_glob(normalized_path: str, pattern: str) -> bool:
    """Iterative bottom-up DP path-glob matcher (zero recursion, bounded depth)."""
    p_segs = normalized_path.split("/")
    g_segs = pattern.split("/")
    p_len = len(p_segs)
    g_len = len(g_segs)
    if p_len > _MAX_PATH_SEGMENTS or g_len > _MAX_PATH_SEGMENTS:
        return False
    dp = [[False] * (g_len + 1) for _ in range(p_len + 1)]
    dp[p_len][g_len] = True
    for gi in range(g_len - 1, -1, -1):
        if g_segs[gi] == "**":
            if gi == g_len - 1:
                for pi in range(p_len - 1, -1, -1):
                    dp[pi][gi] = True
            else:
                dp[p_len][gi] = dp[p_len][gi + 1]
                for pi in range(p_len - 1, -1, -1):
                    dp[pi][gi] = dp[pi][gi + 1] or dp[pi + 1][gi]
        else:
            for pi in range(p_len - 1, -1, -1):
                if _match_glob_segment(p_segs[pi], g_segs[gi]):
                    dp[pi][gi] = dp[pi + 1][gi + 1]
    return dp[0][0]


def _validate_osa_permitted(permitted: Any) -> str | None:
    if not isinstance(permitted, (list, tuple)) or not permitted:
        return "permitted must be a non-empty list of scope rules"
    for entry in permitted:
        if not isinstance(entry, Mapping):
            return "each permitted entry must be a JSON object"
        if set(entry.keys()) != {"paths", "ops"}:
            return "each permitted entry must have exact keys 'paths' and 'ops'"
        paths = entry["paths"]
        ops = entry["ops"]
        if not isinstance(paths, (list, tuple)) or not paths:
            return "permitted.paths must be a non-empty list"
        for pattern in paths:
            err = _validate_osa_path_glob(pattern)
            if err is not None:
                return err
        if not isinstance(ops, (list, tuple)) or not ops:
            return "permitted.ops must be a non-empty list"
        for op in ops:
            if not _is_clean_field_str(op) or not _OSA_OP_RE.fullmatch(op):
                return f"invalid permitted operation: {op!r}"
    return None


def _validate_osa_payload(payload: Any) -> str | None:
    if not isinstance(payload, Mapping):
        return "OSA payload must be a JSON object"
    keys = set(payload.keys())
    if not _OSA_REQUIRED_PAYLOAD_FIELDS.issubset(keys):
        return "OSA payload missing required OSA-1.1 fields"
    if not keys.issubset(_OSA_ALL_PAYLOAD_FIELDS):
        return "OSA payload contains unknown fields"
    for field in _OSA_REQUIRED_STRING_FIELDS:
        if not _is_clean_field_str(payload[field]):
            return f"missing or invalid string field: {field}"
    for field in _OSA_OPTIONAL_STRING_FIELDS:
        if field in payload and not _is_clean_field_str(payload[field]):
            return f"invalid optional string field: {field}"
    for field in _OSA_REQUIRED_INT_FIELDS:
        if not _is_strict_int(payload[field]):
            return f"missing or invalid integer field: {field}"
    if payload["version"] != 1:
        return "version must be 1"
    if payload["purpose"] != "stage-approval":
        return "purpose must be stage-approval"
    if payload["decision"] != "APPROVE":
        return "decision must be APPROVE"
    if payload["stage"] not in _OSA_STAGES:
        return "stage must be one of G0 through G6"
    if payload["issue"] <= 0:
        return "issue must be a positive integer"
    issued_ts = _parse_osa_timestamp(payload["issued_at"])
    expires_ts = _parse_osa_timestamp(payload["expires_at"])
    if issued_ts is None:
        return "issued_at must be a positive Unix timestamp or UTC RFC 3339 Z string"
    if expires_ts is None:
        return "expires_at must be a positive Unix timestamp or UTC RFC 3339 Z string"
    if expires_ts <= issued_ts:
        return "expires_at must be greater than issued_at"
    if expires_ts - issued_ts > MAX_TTL_SECONDS:
        return "approval lifetime exceeds maximum allowed TTL"
    if not _REPO_RE.fullmatch(payload["repository"]):
        return "repository must match owner/name"
    if not _SHA_RE.fullmatch(payload["spec_sha"]):
        return "spec_sha must be a full lowercase hex commit or tree SHA"
    permitted_err = _validate_osa_permitted(payload["permitted"])
    if permitted_err is not None:
        return permitted_err
    return None


@dataclass(frozen=True)
class ActorRecord:
    """Separated representation of self-reported vs authenticated actor data (EDR-ID-01.1)."""

    claimed_label: str | None
    authenticated_principal: str | None
    role_grants: tuple[str, ...]
    provider: str | None
    harness: str | None
    owner_authorization_ref: str | None
    provenance_tier: str

    def __post_init__(self) -> None:
        if self.provenance_tier not in PROVENANCE_TIERS:
            raise ValueError("invalid provenance_tier: " + str(self.provenance_tier))
        if not isinstance(self.role_grants, tuple) or not all(
            _is_non_empty_str(g) for g in self.role_grants
        ):
            raise ValueError("role_grants must be a tuple of non-empty strings")
        if self.provenance_tier == "DECLARED" and (
            self.authenticated_principal is not None
            or self.role_grants != ()
            or self.owner_authorization_ref is not None
        ):
            raise ValueError(
                "DECLARED actor records cannot carry authenticated principal, role grants, or owner auth"
            )


@dataclass(frozen=True)
class ProvenanceSourceVerdict:
    """Evaluation of whether a provenance source is trusted for protected actions (EDR-ID-02.1)."""

    allowed: bool
    status: str
    reason: str
    provenance_tier: str
    enforcement_state: str
    source_kind: str | None
    scope: str
    checked_revision: str | None


@dataclass(frozen=True)
class ReceiptVerificationResult:
    """Result of verifying a cryptographically signed provenance receipt (EDR-ID-03.1)."""

    valid: bool
    status: str
    reason: str
    issuer: str | None = None
    run_id: str | None = None
    principal: str | None = None


@dataclass(frozen=True)
class OwnerAuthResult:
    """Result of checking owner authorization against the OSA channel boundary (EDR-ID-04.1)."""

    authorized: bool
    status: str
    reason: str


@dataclass(frozen=True)
class EvidenceProvenanceResult:
    """Validation result for DECLARED/OBSERVED/VERIFIED evidence tags (EDR-ID-05.1)."""

    valid: bool
    status: str
    errors: tuple[str, ...]


@dataclass(frozen=True)
class FallbackDraftResult:
    """Decision on whether an alternate-model AI-DRAFT fallback is permitted (EDR-ID-06.1)."""

    allowed: bool
    status: str
    reason: str


@dataclass(frozen=True)
class SpecSubmissionGatesResult:
    """Separated gate outcomes for an authenticated spec submission (EDR-ID-07.1)."""

    identity_binding_accepted: bool
    content_validated: bool
    independent_review_passed: bool
    owner_merged: bool
    implementation_authorized: bool
    ready_for_implementation: bool
    reason: str


def record_self_reported_claim(
    claimed_label: str,
    *,
    provider: str | None = None,
    harness: str | None = None,
) -> ActorRecord:
    """Store a self-reported identity or role label without authenticating it (EDR-ID-01.1).

    The claimed label is stored strictly in ``claimed_label`` and never upgrades
    ``authenticated_principal``, ``role_grants``, or ``owner_authorization_ref``.
    """
    if not _is_non_empty_str(claimed_label):
        raise ValueError("claimed_label must be a non-empty string")
    if provider is not None and not _is_non_empty_str(provider):
        raise ValueError("provider must be a non-empty string or None")
    if harness is not None and not _is_non_empty_str(harness):
        raise ValueError("harness must be a non-empty string or None")
    return ActorRecord(
        claimed_label=claimed_label,
        authenticated_principal=None,
        role_grants=(),
        provider=provider,
        harness=harness,
        owner_authorization_ref=None,
        provenance_tier="DECLARED",
    )


def evaluate_provenance_source(
    source_kind: str | None,
    *,
    claim_value: str | None = None,
    scope: str = "",
    checked_revision: str | None = None,
    trust_hook_available: bool = False,
) -> ProvenanceSourceVerdict:
    """Evaluate whether a provenance source may supply protected execution identity (EDR-ID-02.1).

    Untrusted sources (model prose, caller-supplied execution IDs, PR labels,
    branch names, commit author/email, shared owner PATs) are blocked and kept
    at ``DECLARED``. Missing trust hooks, missing scope/revision, or unknown
    source kinds are recorded as ``UNKNOWN`` / ``NOT_ENFORCED`` and block
    protected promotion.
    """
    _ = claim_value  # Preserved in signature for caller traceability; never trusted here.
    if source_kind is None or (type(source_kind) is str and not source_kind.strip()):
        return ProvenanceSourceVerdict(
            allowed=False,
            status="UNKNOWN",
            reason="MISSING_TRUST_HOOK",
            provenance_tier="DECLARED",
            enforcement_state="NOT_ENFORCED",
            source_kind=None,
            scope=scope if isinstance(scope, str) else "",
            checked_revision=checked_revision if isinstance(checked_revision, str) else None,
        )
    if not _is_utf8_str(source_kind):
        return ProvenanceSourceVerdict(
            allowed=False,
            status="UNKNOWN",
            reason="UNKNOWN_PROVENANCE_SOURCE",
            provenance_tier="DECLARED",
            enforcement_state="NOT_ENFORCED",
            source_kind=None,
            scope=scope if isinstance(scope, str) else "",
            checked_revision=checked_revision if isinstance(checked_revision, str) else None,
        )

    normalized = source_kind.strip().lower()
    if normalized in UNTRUSTED_PROVENANCE_SOURCES:
        return ProvenanceSourceVerdict(
            allowed=False,
            status="BLOCKED",
            reason="UNTRUSTED_PROVENANCE_SOURCE",
            provenance_tier="DECLARED",
            enforcement_state="ENFORCED_REJECT",
            source_kind=normalized,
            scope=scope if isinstance(scope, str) else "",
            checked_revision=checked_revision if isinstance(checked_revision, str) else None,
        )
    if normalized in TRUSTED_PROVENANCE_SOURCES:
        if (
            trust_hook_available is not True
            or not _is_clean_field_str(scope)
            or not _is_clean_field_str(checked_revision)
        ):
            return ProvenanceSourceVerdict(
                allowed=False,
                status="UNKNOWN",
                reason="MISSING_TRUST_HOOK",
                provenance_tier="DECLARED",
                enforcement_state="NOT_ENFORCED",
                source_kind=normalized,
                scope=scope if isinstance(scope, str) else "",
                checked_revision=checked_revision if isinstance(checked_revision, str) else None,
            )
        return ProvenanceSourceVerdict(
            allowed=True,
            status="ACCEPTED_CHANNEL",
            reason="TRUSTED_PROVENANCE_CHANNEL",
            provenance_tier="OBSERVED",
            enforcement_state="REQUIRES_RECEIPT_VERIFICATION",
            source_kind=normalized,
            scope=scope,
            checked_revision=checked_revision,
        )
    return ProvenanceSourceVerdict(
        allowed=False,
        status="UNKNOWN",
        reason="UNKNOWN_PROVENANCE_SOURCE",
        provenance_tier="DECLARED",
        enforcement_state="NOT_ENFORCED",
        source_kind=normalized,
        scope=scope if isinstance(scope, str) else "",
        checked_revision=checked_revision if isinstance(checked_revision, str) else None,
    )


def create_provenance_receipt(
    fields: Mapping[str, Any],
    private_key: bytes,
) -> dict[str, Any]:
    """Create a domain-separated Ed25519-signed provenance receipt (EDR-ID-03.1).

    Intended for trusted control planes and isolated test fixtures using
    throwaway keys (OSA-6.4). Private keys must never enter repositories or CI.
    """
    if not isinstance(private_key, (bytes, bytearray)) or len(private_key) != 32:
        raise ValueError("private_key must be 32 bytes")
    err = _validate_receipt_payload(fields)
    if err is not None:
        raise ValueError(err)

    payload = {key: fields[key] for key in (*_RECEIPT_STRING_FIELDS, *_RECEIPT_INT_FIELDS)}
    signing_input = RECEIPT_DOMAIN_PREFIX + _canonical_json_bytes(payload)
    signature = ed25519_sign(bytes(private_key), signing_input)
    return {
        "schema": "edr-provenance-receipt@v1",
        "payload": payload,
        "signature": _b64url_encode(signature),
    }


def create_owner_approval_record(
    fields: Mapping[str, Any],
    private_key: bytes,
    *,
    key_id: str = "ky-owner",
) -> dict[str, Any]:
    """Create a domain-separated Ed25519-signed OSA-1.1 approval fixture (EDR-ID-04.1, OSA-6.4).

    Intended exclusively for isolated unit/regression tests using throwaway keys.
    Real owner approvals are signed offline on Ky's dedicated device/hardware key.
    """
    if not _is_clean_field_str(key_id):
        raise ValueError("key_id must be a clean non-empty string")
    if not isinstance(private_key, (bytes, bytearray)) or len(private_key) != 32:
        raise ValueError("private_key must be 32 bytes")
    err = _validate_osa_payload(fields)
    if err is not None:
        raise ValueError(err)

    payload: dict[str, Any] = {}
    for key in sorted(fields.keys()):
        if key == "permitted":
            payload[key] = [
                {"paths": list(entry["paths"]), "ops": list(entry["ops"])}
                for entry in fields["permitted"]
            ]
        else:
            payload[key] = fields[key]
    signing_input = OSA_APPROVAL_DOMAIN_PREFIX + _canonical_json_bytes(payload)
    signature = ed25519_sign(bytes(private_key), signing_input)
    return {
        "schema": "osa-owner-approval@v1",
        "key_id": key_id,
        "payload": payload,
        "signature": _b64url_encode(signature),
    }


def verify_provenance_receipt(
    receipt: Any,
    *,
    trusted_issuer_keys: Mapping[str, bytes],
    expected_binding: Mapping[str, Any],
    revoked_run_ids: Collection[str] = (),
    revoked_nonces: Collection[str] = (),
    consumed_nonces: Collection[str] = (),
    now: int | None = None,
) -> ReceiptVerificationResult:
    """Verify a provenance receipt's issuer, signature, freshness, and exact bindings (EDR-ID-03.1)."""
    if not isinstance(receipt, Mapping):
        return ReceiptVerificationResult(False, "FAIL", "RECEIPT_MALFORMED")
    if set(receipt.keys()) != {"schema", "payload", "signature"}:
        return ReceiptVerificationResult(False, "FAIL", "RECEIPT_MALFORMED")
    if receipt.get("schema") != "edr-provenance-receipt@v1":
        return ReceiptVerificationResult(False, "FAIL", "RECEIPT_MALFORMED")

    payload = receipt.get("payload")
    if _validate_receipt_payload(payload) is not None:
        return ReceiptVerificationResult(False, "FAIL", "RECEIPT_MALFORMED")
    assert isinstance(payload, Mapping)

    if not isinstance(expected_binding, Mapping):
        return ReceiptVerificationResult(False, "FAIL", "EXPECTED_BINDING_INCOMPLETE")
    unknown_binding_keys = set(expected_binding.keys()) - _RECEIPT_ALLOWED_BINDING_KEYS
    if unknown_binding_keys:
        return ReceiptVerificationResult(False, "FAIL", "EXPECTED_BINDING_UNKNOWN_KEY")
    for field in _RECEIPT_BOUND_FIELDS:
        if field not in expected_binding:
            return ReceiptVerificationResult(False, "FAIL", "EXPECTED_BINDING_INCOMPLETE")

    if not (
        _is_safe_string_collection(revoked_run_ids)
        and _is_safe_string_collection(revoked_nonces)
        and _is_safe_string_collection(consumed_nonces)
    ):
        return ReceiptVerificationResult(False, "FAIL", "INVALID_REVOCATION_OR_REPLAY_STORE")

    if now is not None and not _is_strict_int(now):
        return ReceiptVerificationResult(False, "FAIL", "INVALID_CLOCK")

    issuer = payload["issuer"]
    if not isinstance(trusted_issuer_keys, Mapping) or issuer not in trusted_issuer_keys:
        return ReceiptVerificationResult(False, "FAIL", "UNTRUSTED_ISSUER", issuer=issuer)
    public_key = trusted_issuer_keys[issuer]
    if not isinstance(public_key, (bytes, bytearray)) or len(public_key) != 32:
        return ReceiptVerificationResult(False, "FAIL", "UNTRUSTED_ISSUER", issuer=issuer)

    try:
        signature = _b64url_decode_ed25519_sig(receipt.get("signature"))
    except ValueError:
        return ReceiptVerificationResult(False, "FAIL", "RECEIPT_MALFORMED", issuer=issuer)

    # Verify cryptographic signature before trusting any claim inside payload.
    canonical_payload = {
        key: payload[key] for key in (*_RECEIPT_STRING_FIELDS, *_RECEIPT_INT_FIELDS)
    }
    signing_input = RECEIPT_DOMAIN_PREFIX + _canonical_json_bytes(canonical_payload)
    if not _ed25519_verify_strict(bytes(public_key), signing_input, signature):
        return ReceiptVerificationResult(False, "FAIL", "INVALID_SIGNATURE", issuer=issuer)

    current = now if now is not None else int(time.time())
    if current < payload["issued_at"]:
        return ReceiptVerificationResult(
            False, "FAIL", "RECEIPT_NOT_YET_VALID", issuer=issuer, run_id=payload["run_id"]
        )
    if current >= payload["expires_at"]:
        return ReceiptVerificationResult(
            False, "FAIL", "RECEIPT_EXPIRED", issuer=issuer, run_id=payload["run_id"]
        )

    if payload["run_id"] in revoked_run_ids or payload["nonce"] in revoked_nonces:
        return ReceiptVerificationResult(
            False, "FAIL", "RECEIPT_REVOKED", issuer=issuer, run_id=payload["run_id"]
        )
    if payload["nonce"] in consumed_nonces:
        return ReceiptVerificationResult(
            False, "FAIL", "RECEIPT_REPLAYED", issuer=issuer, run_id=payload["run_id"]
        )

    for field in _RECEIPT_BOUND_FIELDS:
        actual = payload[field]
        expected = expected_binding[field]
        if isinstance(actual, str):
            matched = _const_time_str_eq(actual, expected)
        else:
            matched = type(actual) is type(expected) and actual == expected
        if not matched:
            return ReceiptVerificationResult(
                False,
                "FAIL",
                f"BINDING_MISMATCH:{field}",
                issuer=issuer,
                run_id=payload["run_id"],
            )

    return ReceiptVerificationResult(
        valid=True,
        status="VERIFIED",
        reason="RECEIPT_VERIFIED",
        issuer=issuer,
        run_id=payload["run_id"],
        principal=payload["principal"],
    )


def verify_owner_authorization(
    *,
    channel_available: bool,
    approval_source: str | None,
    expected_repository: str,
    expected_issue: int,
    expected_spec_sha: str,
    expected_stage: str,
    attempted_paths: Collection[str] | None = None,
    attempted_operations: Collection[str] | None = None,
    attempted_changes: Collection[tuple[str, str]] | None = None,
    expected_task_id: str | None = None,
    approval_record: Any = None,
    pinned_owner_keys: Mapping[str, bytes] | None = None,
    revoked_record_ids: Collection[str] = (),
    revoked_nonces: Collection[str] = (),
    consumed_nonces: Collection[str] = (),
    now: int | None = None,
) -> OwnerAuthResult:
    """Verify owner authorization through an OSA-1.1 / OSA-4.4 conformant channel (EDR-ID-04.1).

    Rejects KyPython commits, GitHub comments, PR author/body/label metadata,
    model assertions, agent-held PATs, and AIV vault tokens. Holds with
    ``UNVERIFIABLE_APPROVER`` whenever the ``B1`` channel is unavailable.
    Validates pinned owner keys up front (``KEY_UNPINNED``, OSA-4.4 step 1),
    verifies the Ed25519 signature over exact UTF-8 canonical bytes BEFORE
    parsing/validating the OSA-1.1 payload (OSA-1.2, OSA-4.4), then enforces
    repository, issue, ``spec_sha``, stage, optional ``task_id``, and signed
    ``permitted`` path/operation bounds (OSA-1.4, A14) with honest OSA-7.1 wording.
    """
    normalized_source = (
        approval_source.strip().lower() if _is_utf8_str(approval_source) else None
    )
    if normalized_source in FORBIDDEN_OWNER_AUTH_SUBSTITUTES:
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="FORBIDDEN_OWNER_AUTH_SUBSTITUTE",
        )
    if channel_available is not True:
        return OwnerAuthResult(
            authorized=False,
            status="HOLD",
            reason="UNVERIFIABLE_APPROVER",
        )
    if normalized_source != "osa_signed_channel":
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="UNTRUSTED_OWNER_AUTH_CHANNEL",
        )

    # OSA-4.4 Step 1 & A10: validate the entire pinned key map from main BEFORE checking record.
    if not isinstance(pinned_owner_keys, Mapping) or not pinned_owner_keys:
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="KEY_UNPINNED",
        )
    validated_pinned_keys: dict[str, bytes] = {}
    for pinned_id, pinned_pub in pinned_owner_keys.items():
        if (
            not _is_clean_field_str(pinned_id)
            or not isinstance(pinned_pub, (bytes, bytearray))
            or not _is_canonical_ed25519_point_bytes(bytes(pinned_pub))
        ):
            return OwnerAuthResult(
                authorized=False,
                status="DENY",
                reason="KEY_UNPINNED",
            )
        validated_pinned_keys[pinned_id] = bytes(pinned_pub)

    if not (
        _is_safe_string_collection(revoked_record_ids)
        and _is_safe_string_collection(revoked_nonces)
        and _is_safe_string_collection(consumed_nonces)
    ):
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="INVALID_REVOCATION_OR_REPLAY_STORE",
        )
    if now is not None and not _is_strict_int(now):
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="INVALID_CLOCK",
        )
    if (
        not _is_clean_field_str(expected_repository)
        or not _REPO_RE.fullmatch(expected_repository)
        or not _is_strict_int(expected_issue)
        or expected_issue <= 0
        or not _is_clean_field_str(expected_spec_sha)
        or not _SHA_RE.fullmatch(expected_spec_sha)
        or not _is_clean_field_str(expected_stage)
        or expected_stage not in _OSA_STAGES
        or (expected_task_id is not None and not _is_clean_field_str(expected_task_id))
    ):
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="INVALID_EXPECTED_SUBJECT",
        )

    # Build exact case-sensitive POSIX (path, op) pairs to check against signed permitted rules.
    attempted_pairs: list[tuple[str, str]] = []
    if attempted_changes is not None:
        if (
            attempted_paths is not None
            or attempted_operations is not None
            or isinstance(attempted_changes, (str, bytes, bytearray, Mapping))
            or not isinstance(attempted_changes, Collection)
            or not attempted_changes
        ):
            return OwnerAuthResult(
                authorized=False,
                status="DENY",
                reason="INVALID_EXPECTED_SUBJECT",
            )
        for pair in attempted_changes:
            if not isinstance(pair, tuple) or len(pair) != 2:
                return OwnerAuthResult(
                    authorized=False,
                    status="DENY",
                    reason="INVALID_EXPECTED_SUBJECT",
                )
            raw_path, raw_op = pair
            norm_path = _normalize_posix_relative_path(raw_path)
            if (
                norm_path is None
                or not _is_clean_field_str(raw_op)
                or not _OSA_OP_RE.fullmatch(raw_op)
            ):
                return OwnerAuthResult(
                    authorized=False,
                    status="DENY",
                    reason="INVALID_EXPECTED_SUBJECT",
                )
            attempted_pairs.append((norm_path, raw_op))
    else:
        if (
            not _is_safe_string_collection(attempted_paths)
            or not attempted_paths
            or not _is_safe_string_collection(attempted_operations)
            or not attempted_operations
        ):
            return OwnerAuthResult(
                authorized=False,
                status="DENY",
                reason="INVALID_EXPECTED_SUBJECT",
            )
        assert attempted_paths is not None and attempted_operations is not None
        norm_paths: list[str] = []
        for raw_path in attempted_paths:
            norm_path = _normalize_posix_relative_path(raw_path)
            if norm_path is None:
                return OwnerAuthResult(
                    authorized=False,
                    status="DENY",
                    reason="INVALID_EXPECTED_SUBJECT",
                )
            norm_paths.append(norm_path)
        norm_ops: list[str] = []
        for raw_op in attempted_operations:
            if not _is_clean_field_str(raw_op) or not _OSA_OP_RE.fullmatch(raw_op):
                return OwnerAuthResult(
                    authorized=False,
                    status="DENY",
                    reason="INVALID_EXPECTED_SUBJECT",
                )
            norm_ops.append(raw_op)
        for norm_path in norm_paths:
            for norm_op in norm_ops:
                attempted_pairs.append((norm_path, norm_op))

    # OSA-4.4 Step 2: signature present.
    if not isinstance(approval_record, Mapping):
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_MISSING",
        )
    if approval_record.get("signature") in (None, ""):
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_MISSING",
        )
    if set(approval_record.keys()) != {"schema", "key_id", "payload", "signature"}:
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_INVALID",
        )
    if approval_record.get("schema") != "osa-owner-approval@v1":
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_INVALID",
        )

    # OSA-4.4 Step 3 (A2, A9): trust root is validly pinned; unknown/forged record key_id is INVALID.
    key_id = approval_record.get("key_id")
    if not _is_clean_field_str(key_id) or key_id not in validated_pinned_keys:
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_INVALID",
        )
    owner_pub = validated_pinned_keys[key_id]

    try:
        signature = _b64url_decode_ed25519_sig(approval_record.get("signature"))
    except ValueError:
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_INVALID",
        )

    # OSA-1.2 & OSA-4.4: verify cryptographic signature over exact UTF-8 bytes BEFORE parsing payload.
    raw_payload = approval_record.get("payload")
    raw_was_serialized = False
    if isinstance(raw_payload, (bytes, bytearray)):
        raw_payload_bytes = bytes(raw_payload)
        raw_was_serialized = True
    elif _is_utf8_str(raw_payload):
        raw_payload_bytes = raw_payload.encode("utf-8")
        raw_was_serialized = True
    elif isinstance(raw_payload, Mapping):
        try:
            raw_payload_bytes = _canonical_json_bytes(raw_payload)
        except (TypeError, ValueError, RecursionError):
            return OwnerAuthResult(
                authorized=False,
                status="DENY",
                reason="OWNER_SIGNATURE_INVALID",
            )
    else:
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_INVALID",
        )

    signing_input = OSA_APPROVAL_DOMAIN_PREFIX + raw_payload_bytes
    if not _ed25519_verify_strict(owner_pub, signing_input, signature):
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_INVALID",
        )

    if raw_was_serialized:
        try:
            payload: Any = json.loads(
                raw_payload_bytes.decode("utf-8"),
                parse_constant=_reject_json_constant,
            )
            if not isinstance(payload, Mapping) or _canonical_json_bytes(payload) != raw_payload_bytes:
                return OwnerAuthResult(
                    authorized=False,
                    status="DENY",
                    reason="OWNER_SIGNATURE_INVALID",
                )
        except (UnicodeDecodeError, ValueError, TypeError, RecursionError):
            return OwnerAuthResult(
                authorized=False,
                status="DENY",
                reason="OWNER_SIGNATURE_INVALID",
            )
    else:
        payload = raw_payload

    if _validate_osa_payload(payload) is not None:
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_INVALID",
        )
    assert isinstance(payload, Mapping)

    if (
        not _const_time_str_eq(payload["repository"], expected_repository)
        or payload["issue"] != expected_issue
        or not _const_time_str_eq(payload["spec_sha"], expected_spec_sha)
        or not _const_time_str_eq(payload["stage"], expected_stage)
    ):
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_WRONG_SUBJECT",
        )
    if expected_task_id is not None and (
        "task_id" not in payload
        or not _const_time_str_eq(payload["task_id"], expected_task_id)
    ):
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_WRONG_SUBJECT",
        )

    # OSA-1.4 & OSA-4.4: every attempted (path, operation) pair must be covered by a SINGLE signed rule.
    permitted_rules = payload["permitted"]
    for norm_path, op in attempted_pairs:
        covered = any(
            op in rule["ops"]
            and any(_match_path_glob(norm_path, pattern) for pattern in rule["paths"])
            for rule in permitted_rules
        )
        if not covered:
            return OwnerAuthResult(
                authorized=False,
                status="DENY",
                reason="OWNER_SIGNATURE_WRONG_SUBJECT",
            )

    issued_ts = _parse_osa_timestamp(payload["issued_at"])
    expires_ts = _parse_osa_timestamp(payload["expires_at"])
    assert issued_ts is not None and expires_ts is not None
    current = now if now is not None else int(time.time())
    if current < issued_ts or current >= expires_ts:
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_EXPIRED",
        )

    canonical_record_digest = "sha256:" + hashlib.sha256(raw_payload_bytes).hexdigest()
    explicit_record_id = payload.get("record_id")
    if (
        (explicit_record_id is not None and explicit_record_id in revoked_record_ids)
        or canonical_record_digest in revoked_record_ids
        or payload["nonce"] in revoked_nonces
    ):
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_REVOKED",
        )
    if payload["nonce"] in consumed_nonces:
        return OwnerAuthResult(
            authorized=False,
            status="DENY",
            reason="OWNER_SIGNATURE_REPLAYED",
        )

    # OSA-7.1 honest wording: verified cryptographically against pinned key on main.
    return OwnerAuthResult(
        authorized=True,
        status="AUTHORIZED",
        reason="signature verified against the key pinned on main",
    )


def validate_evidence_provenance(
    evidence_fields: Mapping[str, Any],
    *,
    expected_revision: str | None = None,
) -> EvidenceProvenanceResult:
    """Validate explicit DECLARED/OBSERVED/VERIFIED provenance tags on evidence (EDR-ID-05.1).

    Requires ``agent_identity``, ``credential_grant``, and ``code_provenance``
    and validates *every* entry present in ``evidence_fields``. Blocks syntactic
    EARS, subprocess exit-0, git metadata, self-reported checks, untrusted
    ``verifier_source`` tokens, cross-field ``check_kind`` mismatches, and
    inconsistent ``checked_revision`` values from claiming ``VERIFIED``.
    """
    if not isinstance(evidence_fields, Mapping):
        return EvidenceProvenanceResult(False, "FAIL", ("evidence_fields must be a mapping",))

    if expected_revision is not None and not _is_clean_field_str(expected_revision):
        return EvidenceProvenanceResult(
            False, "FAIL", ("INVALID_EXPECTED_REVISION",)
        )

    errors: list[str] = []
    for req_field in REQUIRED_EVIDENCE_FIELDS:
        if req_field not in evidence_fields:
            errors.append(f"MISSING_FIELD:{req_field}")

    observed_revisions: set[str] = set()
    for field_name, entry in evidence_fields.items():
        if not _is_clean_field_str(field_name):
            errors.append("INVALID_FIELD_NAME")
            continue
        if not isinstance(entry, Mapping):
            errors.append(f"INVALID_ENTRY:{field_name}")
            continue

        tier = entry.get("provenance_tier")
        tier_valid = _is_utf8_str(tier) and tier in PROVENANCE_TIERS
        if not tier_valid:
            errors.append(f"INVALID_PROVENANCE_TIER:{field_name}")

        check_kind = entry.get("check_kind")
        kind_valid = _is_utf8_str(check_kind) and check_kind in CHECK_KIND_MAX_TIER
        if not kind_valid:
            errors.append(f"UNKNOWN_CHECK_KIND:{field_name}")

        for req_key in ("value", "verifier_source", "scope", "checked_revision"):
            if not _is_clean_field_str(entry.get(req_key)):
                errors.append(f"MISSING_METADATA:{field_name}.{req_key}")

        rev = entry.get("checked_revision")
        if _is_clean_field_str(rev):
            observed_revisions.add(rev)
            if expected_revision is not None and not _const_time_str_eq(rev, expected_revision):
                errors.append(f"REVISION_DRIFT:{field_name}")

        verifier_source = entry.get("verifier_source")
        if (
            tier_valid
            and tier != "DECLARED"
            and _is_clean_field_str(verifier_source)
            and verifier_source.lower() in _UNTRUSTED_VERIFIER_SOURCES
        ):
            errors.append(
                f"UNTRUSTED_VERIFIER_SOURCE:{field_name}:{verifier_source}"
            )

        if tier_valid and kind_valid:
            assert isinstance(tier, str) and isinstance(check_kind, str)
            max_tier = CHECK_KIND_MAX_TIER[check_kind]
            if _TIER_RANK[tier] > _TIER_RANK[max_tier]:
                errors.append(
                    f"INFLATED_PROVENANCE_TIER:{field_name}:"
                    f"check_kind={check_kind} cannot claim {tier} (max {max_tier})"
                )
            elif (
                tier == "VERIFIED"
                and field_name in _FIELD_VERIFIED_CHECK_KINDS
                and check_kind not in _FIELD_VERIFIED_CHECK_KINDS[field_name]
            ):
                errors.append(
                    f"INCOMPATIBLE_CHECK_KIND:{field_name}:"
                    f"check_kind={check_kind} cannot verify {field_name}"
                )

    if len(observed_revisions) > 1:
        errors.append("REVISION_DRIFT:inconsistent checked_revision across evidence fields")

    if errors:
        return EvidenceProvenanceResult(False, "FAIL", tuple(errors))
    return EvidenceProvenanceResult(True, "VALID", ())


def evaluate_alternate_model_draft(
    *,
    actor_label: str,
    attributed_provider: str,
    target_path: str,
    operation: str,
    draft_banner: str,
) -> FallbackDraftResult:
    """Enforce out-of-protected-path AI-DRAFT boundaries for alternate models (EDR-ID-06.1)."""
    if (
        not _is_clean_field_str(actor_label)
        or not _is_clean_field_str(attributed_provider)
    ):
        return FallbackDraftResult(False, "DENY", "MISSING_TRUTHFUL_ATTRIBUTION")

    if not _is_non_empty_str(draft_banner) or _has_control_or_invisible_chars(draft_banner):
        return FallbackDraftResult(False, "DENY", "MISSING_AI_DRAFT_BANNER")

    if (
        _contains_impersonation(actor_label)
        or _contains_impersonation(attributed_provider)
        or _contains_impersonation(draft_banner)
    ):
        return FallbackDraftResult(False, "DENY", "IMPERSONATION_FORBIDDEN")

    if operation != "prepare_ai_draft":
        return FallbackDraftResult(False, "DENY", "FORBIDDEN_FALLBACK_OPERATION")

    if _is_protected_or_unsafe_path(target_path):
        return FallbackDraftResult(False, "DENY", "PROTECTED_PATH_FORBIDDEN")

    normalized_banner = unicodedata.normalize("NFKC", draft_banner).strip()
    if not _DRAFT_BANNER_RE.search(normalized_banner):
        return FallbackDraftResult(False, "DENY", "MISSING_AI_DRAFT_BANNER")

    return FallbackDraftResult(
        allowed=True,
        status="ALLOWED_OUT_OF_PROTECTED_PATH",
        reason="TRUTHFUL_AI_DRAFT_OUTSIDE_PROTECTED_PATHS",
    )


def evaluate_authenticated_spec_submission(
    *,
    receipt: Any,
    trusted_issuer_keys: Mapping[str, bytes],
    expected_binding: Mapping[str, Any],
    enrolled_spec_authors: Collection[str],
    artifact_bytes: bytes | None = None,
    standing_spec_authors: Collection[str] = (),
    delegation_verified: bool = False,
    revoked_run_ids: Collection[str] = (),
    revoked_nonces: Collection[str] = (),
    consumed_nonces: Collection[str] = (),
    now: int | None = None,
    content_validated: bool = False,
    independent_review_passed: bool = False,
    owner_merged: bool = False,
    implementation_authorized: bool = False,
) -> SpecSubmissionGatesResult:
    """Accept valid identity binding while preserving downstream gates separately (EDR-ID-07.1)."""
    c_val = content_validated is True
    r_val = independent_review_passed is True
    m_val = owner_merged is True
    i_val = implementation_authorized is True

    def _reject(reason: str) -> SpecSubmissionGatesResult:
        return SpecSubmissionGatesResult(
            identity_binding_accepted=False,
            content_validated=c_val,
            independent_review_passed=r_val,
            owner_merged=m_val,
            implementation_authorized=i_val,
            ready_for_implementation=False,
            reason=reason,
        )

    if not _is_safe_string_collection(enrolled_spec_authors):
        return _reject("INVALID_SPEC_AUTHOR_LIST")
    if any(_WILDCARD_RE.search(a) for a in enrolled_spec_authors):
        return _reject("WILDCARD_SPEC_AUTHOR_FORBIDDEN")
    if not _is_safe_string_collection(standing_spec_authors):
        return _reject("INVALID_SPEC_AUTHOR_LIST")
    if any(_WILDCARD_RE.search(a) for a in standing_spec_authors):
        return _reject("WILDCARD_SPEC_AUTHOR_FORBIDDEN")

    enrolled_normalized = {a.strip().lower() for a in enrolled_spec_authors if a.strip()}
    standing_normalized = {a.strip().lower() for a in standing_spec_authors if a.strip()}
    if not standing_normalized.issubset(enrolled_normalized):
        return _reject("STANDING_AUTHOR_NOT_ENROLLED")

    if not isinstance(expected_binding, Mapping):
        return _reject("EXPECTED_BINDING_INCOMPLETE")
    if expected_binding.get("operation") != "publish_spec":
        return _reject("NON_SPEC_OPERATION")
    if not _is_valid_spec_target_path(expected_binding.get("target")):
        return _reject("NON_SPEC_TARGET")

    if artifact_bytes is None:
        return _reject("ARTIFACT_MISSING")
    if not isinstance(artifact_bytes, (bytes, bytearray)):
        return _reject("ARTIFACT_INVALID")
    if len(artifact_bytes) == 0:
        return _reject("ARTIFACT_MISSING")
    actual_digest = "sha256:" + hashlib.sha256(bytes(artifact_bytes)).hexdigest()
    if not _const_time_str_eq(actual_digest, expected_binding.get("artifact_digest")):
        return _reject("ARTIFACT_DIGEST_MISMATCH")

    verified = verify_provenance_receipt(
        receipt,
        trusted_issuer_keys=trusted_issuer_keys,
        expected_binding=expected_binding,
        revoked_run_ids=revoked_run_ids,
        revoked_nonces=revoked_nonces,
        consumed_nonces=consumed_nonces,
        now=now,
    )
    if not verified.valid or not verified.principal:
        return _reject(verified.reason)

    principal_norm = verified.principal.strip().lower()
    if principal_norm not in enrolled_normalized:
        return _reject("PRINCIPAL_NOT_ENROLLED")

    if principal_norm not in standing_normalized and delegation_verified is not True:
        return _reject("DELEGATION_REQUIRED")

    ready = c_val and r_val and m_val and i_val
    return SpecSubmissionGatesResult(
        identity_binding_accepted=True,
        content_validated=c_val,
        independent_review_passed=r_val,
        owner_merged=m_val,
        implementation_authorized=i_val,
        ready_for_implementation=ready,
        reason="IDENTITY_BINDING_ACCEPTED",
    )
