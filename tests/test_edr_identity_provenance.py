"""Tests for identity-claim separation and provenance semantics (EDR Task 6).

Verifies acceptance criteria from specs/engineering-decision-retention:
- EDR-ID-01.1: Self-reported identity/role labels stored separately; never
  upgraded into authenticated identity or role grants.
- EDR-ID-02.1: Protected provenance comes only from trusted control plane or
  authenticated publisher with active trust hooks; untrusted sources rejected;
  missing trust hooks recorded as UNKNOWN / NOT_ENFORCED and block promotion.
- EDR-ID-03.1: Cryptographically authenticated provenance receipts bind
  run_id, principal, repository, issue, task_id, phase, source_revision,
  artifact_digest, target, expiry/revocation, and operation; any reuse with
  changed document, SHA, task, or destination is rejected.
- EDR-ID-04.1: Owner authorization requires a cryptographically verified
  OSA-conformant channel an agent cannot self-issue; KyPython commits/comments/
  PRs, model assertions, AIV tokens, and agent-held PATs are rejected;
  unavailable B1 channel returns HOLD.
- EDR-ID-05.1: Evidence fields (agent_identity, credential_grant,
  code_provenance, and any additional evidence fields) carry explicit
  DECLARED/OBSERVED/VERIFIED tiers with check provenance, trusted verifier
  source, consistent revision, and scope; syntactic EARS and subprocess exit-0
  checks cannot promote untested semantic/security invariants to VERIFIED.
- EDR-ID-06.1: Alternate models without enrollment/delegation/receipt may only
  prepare truthfully attributed AI-DRAFT — NOT APPROVED outside protected
  paths; impersonation (including Unicode/underscore/provider/banner tricks),
  specs/ or protected policy writes, stage advance, dispatch, and new sessions
  are blocked.
- EDR-ID-07.1: Valid authenticated, task-authorized spec authors with matching
  receipts and artifact digests have identity binding accepted while keeping
  content validation, independent review, owner merge, and implementation
  authorization as separate gates.
"""

import base64
import copy
import dataclasses
import hashlib
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from agent_vault.provenance import (
    OSA_APPROVAL_DOMAIN_PREFIX,
    PROVENANCE_TIERS,
    ActorRecord,
    create_owner_approval_record,
    create_provenance_receipt,
    evaluate_alternate_model_draft,
    evaluate_authenticated_spec_submission,
    evaluate_provenance_source,
    record_self_reported_claim,
    validate_evidence_provenance,
    verify_owner_authorization,
    verify_provenance_receipt,
)
from agent_vault.token import (
    TokenError,
    create_token,
    ed25519_sign,
    generate_keypair,
    verify_token,
)

# Fixed deterministic reference time (2026-12-21T22:00:00Z).
NOW = 1797890400

SAMPLE_ARTIFACT = b"# Requirements: EDR\n1. EDR-ID-01.1 SHALL hold.\n"
SAMPLE_DIGEST = "sha256:" + hashlib.sha256(SAMPLE_ARTIFACT).hexdigest()
SAMPLE_SHA = "e836c305d7add5015bd3bd72317d3f47af94b11f"


def _sample_receipt_fields(issuer: str = "trusted-ci-control-plane") -> dict:
    return {
        "issuer": issuer,
        "run_id": "run-20261221-001",
        "principal": "kiro-agent[bot]",
        "repository": "KyPython/ai-governance",
        "issue": 225,
        "task_id": "edr-task-6",
        "phase": "G1",
        "source_revision": SAMPLE_SHA,
        "artifact_digest": SAMPLE_DIGEST,
        "target": "specs/engineering-decision-retention/requirements.md",
        "operation": "publish_spec",
        "issued_at": NOW - 60,
        "expires_at": NOW + 600,
        "nonce": "nonce-edr-task6-0001",
    }


def _sample_expected_binding() -> dict:
    return {
        "run_id": "run-20261221-001",
        "principal": "kiro-agent[bot]",
        "repository": "KyPython/ai-governance",
        "issue": 225,
        "task_id": "edr-task-6",
        "phase": "G1",
        "source_revision": SAMPLE_SHA,
        "artifact_digest": SAMPLE_DIGEST,
        "target": "specs/engineering-decision-retention/requirements.md",
        "operation": "publish_spec",
    }


def _sample_osa_fields() -> dict:
    return {
        "purpose": "stage-approval",
        "version": 1,
        "record_id": "osa-20261221-001",
        "repository": "KyPython/ai-governance",
        "issue": 225,
        "task_id": "edr-task-6",
        "spec_sha": SAMPLE_SHA,
        "stage": "G2",
        "decision": "APPROVE",
        "permitted": [
            {
                "paths": ["specs/engineering-decision-retention/**"],
                "ops": ["add", "modify"],
            }
        ],
        "issued_at": NOW - 30,
        "expires_at": NOW + 600,
        "nonce": "osa-nonce-0001",
    }


class TestEdrIdentityProvenance(unittest.TestCase):
    """EDR Task 6 tests covering EDR-ID-01.1 through EDR-ID-07.1."""

    def test_EDR_ID_01_self_label_is_not_authentication(self):
        """EDR-ID-01.1: Self-reported display label stays isolated and DECLARED."""
        actor = record_self_reported_claim(
            "As Kiro (spec-author role)",
            provider="third-party-model",
            harness="chat-session",
        )
        self.assertEqual(actor.claimed_label, "As Kiro (spec-author role)")
        self.assertIsNone(actor.authenticated_principal)
        self.assertEqual(actor.role_grants, ())
        self.assertIsNone(actor.owner_authorization_ref)
        self.assertEqual(actor.provider, "third-party-model")
        self.assertEqual(actor.harness, "chat-session")
        self.assertEqual(actor.provenance_tier, "DECLARED")

        # ActorRecord is immutable.
        with self.assertRaises(dataclasses.FrozenInstanceError):
            actor.authenticated_principal = "kiro-agent[bot]"  # type: ignore[misc]

        # Even claiming an exact enrolled login never upgrades authentication.
        spoofed = record_self_reported_claim("kiro-agent[bot]")
        self.assertEqual(spoofed.claimed_label, "kiro-agent[bot]")
        self.assertIsNone(spoofed.authenticated_principal)
        self.assertEqual(spoofed.role_grants, ())
        self.assertEqual(spoofed.provenance_tier, "DECLARED")

        # Invalid inputs and inconsistent DECLARED records fail closed.
        for bad_label in ("", "   ", 123, "\ud800"):
            with self.assertRaises(ValueError):
                record_self_reported_claim(bad_label)  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            record_self_reported_claim("As Kiro", provider="   ")
        with self.assertRaises(ValueError):
            ActorRecord(
                claimed_label="As Kiro",
                authenticated_principal="kiro-agent[bot]",
                role_grants=("spec-author",),
                provider=None,
                harness=None,
                owner_authorization_ref=None,
                provenance_tier="DECLARED",
            )

    def test_EDR_ID_02_untrusted_sources_and_missing_trust_hooks_block(self):
        """EDR-ID-02.1: Untrusted provenance sources reject; missing hooks hold."""
        untrusted_sources = [
            "model_prose",
            "MODEL_PROSE",
            "caller_execution_id",
            "execution_id",
            "pr_label",
            "branch_name",
            "commit_author_email",
            "commit_author",
            "commit_email",
            "shared_owner_pat",
        ]
        for source_kind in untrusted_sources:
            with self.subTest(source_kind=source_kind):
                verdict = evaluate_provenance_source(
                    source_kind,
                    claim_value="kiro-agent[bot]",
                    scope="protected_spec_publication",
                    checked_revision=SAMPLE_SHA,
                    trust_hook_available=True,
                )
                self.assertFalse(verdict.allowed)
                self.assertEqual(verdict.status, "BLOCKED")
                self.assertEqual(verdict.reason, "UNTRUSTED_PROVENANCE_SOURCE")
                self.assertEqual(verdict.provenance_tier, "DECLARED")

        # Missing trust hook records UNKNOWN / NOT_ENFORCED and blocks promotion.
        for missing_src in (None, "", "   "):
            missing = evaluate_provenance_source(
                missing_src,
                scope="protected_spec_publication",
                checked_revision=SAMPLE_SHA,
            )
            self.assertFalse(missing.allowed)
            self.assertEqual(missing.status, "UNKNOWN")
            self.assertEqual(missing.enforcement_state, "NOT_ENFORCED")
            self.assertEqual(missing.reason, "MISSING_TRUST_HOOK")

        # Bare trusted channel WITHOUT trust_hook_available or scope/revision fails closed.
        unwired = evaluate_provenance_source("control_plane_signed")
        self.assertFalse(unwired.allowed)
        self.assertEqual(unwired.status, "UNKNOWN")
        self.assertEqual(unwired.enforcement_state, "NOT_ENFORCED")
        self.assertEqual(unwired.reason, "MISSING_TRUST_HOOK")

        no_rev = evaluate_provenance_source(
            "authenticated_publisher",
            scope="protected_spec_publication",
            checked_revision=None,
            trust_hook_available=True,
        )
        self.assertFalse(no_rev.allowed)
        self.assertEqual(no_rev.reason, "MISSING_TRUST_HOOK")

        # Unrecognized or non-string source kind fails closed.
        for bad_src in ("custom_unverified_header", 42):
            unknown = evaluate_provenance_source(
                bad_src,  # type: ignore[arg-type]
                scope="protected_spec_publication",
                checked_revision=SAMPLE_SHA,
                trust_hook_available=True,
            )
            self.assertFalse(unknown.allowed)
            self.assertEqual(unknown.status, "UNKNOWN")

        # Wired trusted channels pass channel gate (receipt verified separately in EDR-ID-03.1).
        for good_src in ("control_plane_signed", "authenticated_publisher"):
            trusted = evaluate_provenance_source(
                good_src,
                claim_value="kiro-agent[bot]",
                scope="protected_spec_publication",
                checked_revision=SAMPLE_SHA,
                trust_hook_available=True,
            )
            self.assertTrue(trusted.allowed)
            self.assertEqual(trusted.status, "ACCEPTED_CHANNEL")

    def test_EDR_ID_03_receipt_binding_rejects_tamper_drift_expiry_revocation_replay(self):
        """EDR-ID-03.1: Provenance receipt verifies issuer + every bound field."""
        # Throwaway test keys only (OSA-6.4).
        test_priv, test_pub = generate_keypair()
        other_priv, _other_pub = generate_keypair()
        trusted_keys = {"trusted-ci-control-plane": test_pub}

        fields = _sample_receipt_fields()
        fields_before = copy.deepcopy(fields)
        receipt = create_provenance_receipt(fields, test_priv)
        self.assertEqual(fields, fields_before)

        expected = _sample_expected_binding()
        expected_before = copy.deepcopy(expected)

        # Positive control: exact match passes without mutating caller dicts.
        ok = verify_provenance_receipt(
            receipt,
            trusted_issuer_keys=trusted_keys,
            expected_binding=expected,
            now=NOW,
        )
        self.assertTrue(ok.valid)
        self.assertEqual(ok.status, "VERIFIED")
        self.assertEqual(ok.principal, "kiro-agent[bot]")
        self.assertEqual(ok.run_id, fields["run_id"])
        self.assertEqual(expected, expected_before)

        # Non-ASCII UTF-8 bound values never crash hmac.compare_digest (H1).
        unicode_fields = _sample_receipt_fields()
        unicode_fields["target"] = "specs/edr/café—notes.md"
        unicode_receipt = create_provenance_receipt(unicode_fields, test_priv)
        unicode_expected = _sample_expected_binding()
        unicode_expected["target"] = "specs/edr/café—notes.md"
        self.assertTrue(
            verify_provenance_receipt(
                unicode_receipt,
                trusted_issuer_keys=trusted_keys,
                expected_binding=unicode_expected,
                now=NOW,
            ).valid
        )
        unicode_expected_mismatch = dict(unicode_expected, target="specs/edr/other—notes.md")
        res_uni_miss = verify_provenance_receipt(
            unicode_receipt,
            trusted_issuer_keys=trusted_keys,
            expected_binding=unicode_expected_mismatch,
            now=NOW,
        )
        self.assertFalse(res_uni_miss.valid)
        self.assertEqual(res_uni_miss.reason, "BINDING_MISMATCH:target")

        # Non-canonical base64url signatures (garbage, padding, trailing-bit flip) rejected (H2).
        sig_str = receipt["signature"]
        self.assertEqual(len(sig_str), 86)
        alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        flipped_last = alphabet[(alphabet.index(sig_str[-1]) + 1) % 64]
        for bad_sig in (
            f"  !!!{sig_str[:20]}\n$$${sig_str[20:]}==  ",
            sig_str + "==",
            sig_str[:-1] + flipped_last,
        ):
            malleated = dict(receipt, signature=bad_sig)
            res_mal = verify_provenance_receipt(
                malleated,
                trusted_issuer_keys=trusted_keys,
                expected_binding=expected,
                now=NOW,
            )
            self.assertFalse(res_mal.valid)
            self.assertIn(res_mal.reason, ("RECEIPT_MALFORMED", "INVALID_SIGNATURE"))

        # Untrusted / unpinned issuer and wrong key length rejected.
        bad_issuer = verify_provenance_receipt(
            create_provenance_receipt(_sample_receipt_fields(issuer="rogue-issuer"), other_priv),
            trusted_issuer_keys=trusted_keys,
            expected_binding=expected,
            now=NOW,
        )
        self.assertFalse(bad_issuer.valid)
        self.assertEqual(bad_issuer.reason, "UNTRUSTED_ISSUER")

        short_key = verify_provenance_receipt(
            receipt,
            trusted_issuer_keys={"trusted-ci-control-plane": b"short"},
            expected_binding=expected,
            now=NOW,
        )
        self.assertFalse(short_key.valid)
        self.assertEqual(short_key.reason, "UNTRUSTED_ISSUER")

        # Signature made with wrong key or without RECEIPT_DOMAIN_PREFIX rejected (M5).
        forged = verify_provenance_receipt(
            create_provenance_receipt(fields, other_priv),
            trusted_issuer_keys=trusted_keys,
            expected_binding=expected,
            now=NOW,
        )
        self.assertFalse(forged.valid)
        self.assertEqual(forged.reason, "INVALID_SIGNATURE")

        raw_payload_bytes = json.dumps(
            receipt["payload"], sort_keys=True, separators=(",", ":")
        ).encode("utf-8")
        no_prefix_sig = base64.urlsafe_b64encode(
            ed25519_sign(test_priv, raw_payload_bytes)
        ).rstrip(b"=").decode("ascii")
        res_no_prefix = verify_provenance_receipt(
            {"schema": "edr-provenance-receipt@v1", "payload": receipt["payload"], "signature": no_prefix_sig},
            trusted_issuer_keys=trusted_keys,
            expected_binding=expected,
            now=NOW,
        )
        self.assertFalse(res_no_prefix.valid)
        self.assertEqual(res_no_prefix.reason, "INVALID_SIGNATURE")

        wrong_prefix_sig = base64.urlsafe_b64encode(
            ed25519_sign(test_priv, b"ai-governance-stage-approval@v1\n" + raw_payload_bytes)
        ).rstrip(b"=").decode("ascii")
        res_wrong_prefix = verify_provenance_receipt(
            {"schema": "edr-provenance-receipt@v1", "payload": receipt["payload"], "signature": wrong_prefix_sig},
            trusted_issuer_keys=trusted_keys,
            expected_binding=expected,
            now=NOW,
        )
        self.assertFalse(res_wrong_prefix.valid)
        self.assertEqual(res_wrong_prefix.reason, "INVALID_SIGNATURE")

        # Tampered payload or extra top-level / payload keys rejected (M1).
        tampered = copy.deepcopy(receipt)
        tampered["payload"]["artifact_digest"] = "sha256:" + "b" * 64
        self.assertEqual(
            verify_provenance_receipt(
                tampered, trusted_issuer_keys=trusted_keys, expected_binding=expected, now=NOW
            ).reason,
            "INVALID_SIGNATURE",
        )
        extra_top = dict(receipt, unsigned_admin_flag=True)
        self.assertEqual(
            verify_provenance_receipt(
                extra_top, trusted_issuer_keys=trusted_keys, expected_binding=expected, now=NOW
            ).reason,
            "RECEIPT_MALFORMED",
        )

        # Every bound field (including task_id and optional run_id) mismatch rejects reused receipt.
        mismatches = {
            "run_id": "run-different-999",
            "principal": "other-agent",
            "repository": "KyPython/other-repo",
            "issue": 999,
            "task_id": "edr-task-7",
            "phase": "G4",
            "source_revision": "0" * 40,
            "artifact_digest": "sha256:" + "f" * 64,
            "target": "specs/other-spec/requirements.md",
            "operation": "dispatch_code",
        }
        for field_name, wrong_value in mismatches.items():
            with self.subTest(mismatch_field=field_name):
                drifted_expected = dict(expected)
                drifted_expected[field_name] = wrong_value
                res = verify_provenance_receipt(
                    receipt,
                    trusted_issuer_keys=trusted_keys,
                    expected_binding=drifted_expected,
                    now=NOW,
                )
                self.assertFalse(res.valid)
                self.assertEqual(res.reason, f"BINDING_MISMATCH:{field_name}")

        # Incomplete (including omitted run_id) or unknown expected_binding keys fail closed (M1, EDR-ID-03.1).
        self.assertEqual(
            verify_provenance_receipt(
                receipt, trusted_issuer_keys=trusted_keys, expected_binding={}, now=NOW
            ).reason,
            "EXPECTED_BINDING_INCOMPLETE",
        )
        missing_run_id = {k: v for k, v in expected.items() if k != "run_id"}
        self.assertEqual(
            verify_provenance_receipt(
                receipt,
                trusted_issuer_keys=trusted_keys,
                expected_binding=missing_run_id,
                now=NOW,
            ).reason,
            "EXPECTED_BINDING_INCOMPLETE",
        )
        self.assertEqual(
            verify_provenance_receipt(
                receipt,
                trusted_issuer_keys=trusted_keys,
                expected_binding=dict(expected, bogus_key="x"),
                now=NOW,
            ).reason,
            "EXPECTED_BINDING_UNKNOWN_KEY",
        )

        # Expiry, future-issued, revocation, replay, bool clock, and bare-string collection checks (M2).
        self.assertEqual(
            verify_provenance_receipt(
                receipt, trusted_issuer_keys=trusted_keys, expected_binding=expected, now=fields["expires_at"]
            ).reason,
            "RECEIPT_EXPIRED",
        )
        self.assertEqual(
            verify_provenance_receipt(
                receipt, trusted_issuer_keys=trusted_keys, expected_binding=expected, now=fields["issued_at"] - 1
            ).reason,
            "RECEIPT_NOT_YET_VALID",
        )
        self.assertEqual(
            verify_provenance_receipt(
                receipt, trusted_issuer_keys=trusted_keys, expected_binding=expected, now=True
            ).reason,
            "INVALID_CLOCK",
        )
        self.assertEqual(
            verify_provenance_receipt(
                receipt,
                trusted_issuer_keys=trusted_keys,
                expected_binding=expected,
                revoked_run_ids={fields["run_id"]},
                now=NOW,
            ).reason,
            "RECEIPT_REVOKED",
        )
        self.assertEqual(
            verify_provenance_receipt(
                receipt,
                trusted_issuer_keys=trusted_keys,
                expected_binding=expected,
                revoked_nonces={fields["nonce"]},
                now=NOW,
            ).reason,
            "RECEIPT_REVOKED",
        )
        self.assertEqual(
            verify_provenance_receipt(
                receipt,
                trusted_issuer_keys=trusted_keys,
                expected_binding=expected,
                consumed_nonces={fields["nonce"]},
                now=NOW,
            ).reason,
            "RECEIPT_REPLAYED",
        )
        self.assertEqual(
            verify_provenance_receipt(
                receipt,
                trusted_issuer_keys=trusted_keys,
                expected_binding=expected,
                revoked_run_ids="not-a-collection-substring",  # type: ignore[arg-type]
                now=NOW,
            ).reason,
            "INVALID_REVOCATION_OR_REPLAY_STORE",
        )

        # Cross-purpose AIV vault token never verifies as provenance receipt, and vice versa.
        aiv_token = create_token(
            private_key=test_priv,
            agent_id="kiro-agent[bot]",
            role="author",
            task_id="225",
            scopes=["repo:read"],
            now=NOW - 10,
        )
        self.assertEqual(
            verify_provenance_receipt(
                aiv_token, trusted_issuer_keys=trusted_keys, expected_binding=expected, now=NOW
            ).reason,
            "RECEIPT_MALFORMED",
        )
        with self.assertRaises(TokenError):
            verify_token(json.dumps(receipt), test_pub, now=NOW)

        # Strict bool-as-int and negative issued_at rejection.
        bad_bool = _sample_receipt_fields()
        bad_bool["issue"] = True
        with self.assertRaises(ValueError):
            create_provenance_receipt(bad_bool, test_priv)

        bad_iat = _sample_receipt_fields()
        bad_iat["issued_at"] = -10
        with self.assertRaises(ValueError):
            create_provenance_receipt(bad_iat, test_priv)

        crafted_bool_receipt = copy.deepcopy(receipt)
        crafted_bool_receipt["payload"]["issue"] = True
        self.assertEqual(
            verify_provenance_receipt(
                crafted_bool_receipt,
                trusted_issuer_keys=trusted_keys,
                expected_binding=expected,
                now=NOW,
            ).reason,
            "RECEIPT_MALFORMED",
        )

    def test_EDR_ID_04_owner_auth_rejects_substitutes_and_holds_when_b1_unavailable(self):
        """EDR-ID-04.1: Rejects KyPython substitutes; requires OSA-1.1 schema/scope + signature; holds on B1."""
        owner_priv, owner_pub = generate_keypair()
        agent_priv, _agent_pub = generate_keypair()
        pinned_keys = {"ky-owner": owner_pub}
        osa_fields = _sample_osa_fields()
        signed_osa = create_owner_approval_record(osa_fields, owner_priv, key_id="ky-owner")
        valid_paths = ("specs/engineering-decision-retention/requirements.md",)
        valid_ops = ("add", "modify")

        forbidden_substitutes = [
            "kypython_commit",
            "KYPYTHON_COMMIT",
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
        ]
        for sub in forbidden_substitutes:
            with self.subTest(substitute=sub):
                # Forbidden substitute is DENIED even when channel_available=False.
                for avail in (True, False):
                    res = verify_owner_authorization(
                        channel_available=avail,
                        approval_source=sub,
                        expected_repository="KyPython/ai-governance",
                        expected_issue=225,
                        expected_spec_sha=SAMPLE_SHA,
                        expected_stage="G2",
                        attempted_paths=valid_paths,
                        attempted_operations=valid_ops,
                        expected_task_id="edr-task-6",
                        approval_record=signed_osa,
                        pinned_owner_keys=pinned_keys,
                        now=NOW,
                    )
                    self.assertFalse(res.authorized)
                    self.assertEqual(res.status, "DENY")
                    self.assertEqual(res.reason, "FORBIDDEN_OWNER_AUTH_SUBSTITUTE")

        # When B1 OSA channel is unavailable, hold with UNVERIFIABLE_APPROVER.
        b1_hold = verify_owner_authorization(
            channel_available=False,
            approval_source="osa_signed_channel",
            expected_repository="KyPython/ai-governance",
            expected_issue=225,
            expected_spec_sha=SAMPLE_SHA,
            expected_stage="G2",
            attempted_paths=valid_paths,
            attempted_operations=valid_ops,
            expected_task_id="edr-task-6",
            approval_record=signed_osa,
            pinned_owner_keys=pinned_keys,
            now=NOW,
        )
        self.assertFalse(b1_hold.authorized)
        self.assertEqual(b1_hold.status, "HOLD")
        self.assertEqual(b1_hold.reason, "UNVERIFIABLE_APPROVER")

        # Agent-forged signature (signed with unpinned agent key) is denied.
        forged_osa = create_owner_approval_record(osa_fields, agent_priv, key_id="ky-owner")
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=valid_ops,
                expected_task_id="edr-task-6",
                approval_record=forged_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_INVALID",
        )

        # Unpinned/attacker key_id in record against a valid pinned map fails with OWNER_SIGNATURE_INVALID (A2, A9).
        unknown_key_osa = create_owner_approval_record(
            osa_fields, agent_priv, key_id="agent-unpinned-key"
        )
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=valid_ops,
                expected_task_id="edr-task-6",
                approval_record=unknown_key_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_INVALID",
        )

        # Malformed pinned_owner_keys fails with KEY_UNPINNED at Step 1 even when approval_record is None (A10, OSA-4.4).
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=valid_ops,
                expected_task_id="edr-task-6",
                approval_record=None,
                pinned_owner_keys={"ky-owner": b"short-bad-key"},
                now=NOW,
            ).reason,
            "KEY_UNPINNED",
        )

        # Dict type confusion in revocation/replay stores fails closed (M5).
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=valid_ops,
                expected_task_id="edr-task-6",
                approval_record=signed_osa,
                pinned_owner_keys=pinned_keys,
                consumed_nonces={"k1": osa_fields["nonce"]},  # type: ignore[arg-type]
                now=NOW,
            ).reason,
            "INVALID_REVOCATION_OR_REPLAY_STORE",
        )

        # Missing pinned keys, missing record, unsigned record fail closed.
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=valid_ops,
                expected_task_id="edr-task-6",
                approval_record=signed_osa,
                pinned_owner_keys={},
                now=NOW,
            ).reason,
            "KEY_UNPINNED",
        )
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=valid_ops,
                expected_task_id="edr-task-6",
                approval_record=None,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_MISSING",
        )
        unsigned_osa = dict(signed_osa, signature="")
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=valid_ops,
                expected_task_id="edr-task-6",
                approval_record=unsigned_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_MISSING",
        )

        # Required OSA-1.1 schema fields (version, spec_sha, permitted, stage) enforced strictly.
        for bad_override in (
            {"stage": "G99"},
            {"version": 2},
            {"version": True},
            {"permitted": []},
            {"permitted": [{"paths": ["**"], "ops": ["modify"]}]},
            {"permitted": [{"paths": ["*"], "ops": ["modify"]}]},
            {"permitted": [{"paths": ["specs/../roles.yml"], "ops": ["modify"]}]},
            {"permitted": [{"paths": ["specs/a**b/x.md"], "ops": ["modify"]}]},
            {"permitted": [{"paths": ["specs/edr/**"], "ops": ["*"]}]},
            {"permitted": [{"paths": ["specs/edr/**"], "ops": []}]},
        ):
            with self.subTest(bad_osa_override=bad_override), self.assertRaises(ValueError):
                create_owner_approval_record(dict(osa_fields, **bad_override), owner_priv)

        for missing_req in ("version", "spec_sha", "permitted", "nonce", "purpose", "decision"):
            incomplete = {k: v for k, v in osa_fields.items() if k != missing_req}
            with self.subTest(missing_osa_field=missing_req), self.assertRaises(ValueError):
                create_owner_approval_record(incomplete, owner_priv)

        # Wrong spec_sha, wrong stage, out-of-scope path, unauthorized op, and cross-rule mixing denied (OSA-1.4, A14).
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha="1" * 40,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=valid_ops,
                expected_task_id="edr-task-6",
                approval_record=signed_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_WRONG_SUBJECT",
        )
        # A14: touching .github/workflows/ outside permitted specs/<slug>/** is denied.
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=(".github/workflows/governance.yml",),
                attempted_operations=("modify",),
                expected_task_id="edr-task-6",
                approval_record=signed_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_WRONG_SUBJECT",
        )
        # A14: deleting when only add/modify permitted is denied.
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=("delete",),
                expected_task_id="edr-task-6",
                approval_record=signed_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_WRONG_SUBJECT",
        )
        # Single '*' must NOT cross '/' directory boundaries.
        single_star_osa = create_owner_approval_record(
            dict(
                osa_fields,
                permitted=[{"paths": ["specs/engineering-decision-retention/*"], "ops": ["modify"]}],
            ),
            owner_priv,
            key_id="ky-owner",
        )
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=("specs/engineering-decision-retention/nested/file.md",),
                attempted_operations=("modify",),
                expected_task_id="edr-task-6",
                approval_record=single_star_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_WRONG_SUBJECT",
        )
        # Cross-rule mixing (path from rule 1 + op from rule 2) must be denied.
        multi_rule_osa = create_owner_approval_record(
            dict(
                osa_fields,
                permitted=[
                    {"paths": ["specs/engineering-decision-retention/**"], "ops": ["add"]},
                    {"paths": ["tests/test_edr_identity_provenance.py"], "ops": ["modify"]},
                ],
            ),
            owner_priv,
            key_id="ky-owner",
        )
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=("specs/engineering-decision-retention/requirements.md",),
                attempted_operations=("modify",),
                expected_task_id="edr-task-6",
                approval_record=multi_rule_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_WRONG_SUBJECT",
        )
        # Case-sensitive POSIX path checks: uppercase bypass denied, backslash denied, mixed-case permitted passes (H1).
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=("SPECS/ENGINEERING-DECISION-RETENTION/REQUIREMENTS.MD",),
                attempted_operations=("modify",),
                expected_task_id="edr-task-6",
                approval_record=signed_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_WRONG_SUBJECT",
        )
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=(r"specs\engineering-decision-retention\requirements.md",),
                attempted_operations=("modify",),
                expected_task_id="edr-task-6",
                approval_record=signed_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "INVALID_EXPECTED_SUBJECT",
        )
        mixed_case_osa = create_owner_approval_record(
            dict(osa_fields, permitted=[{"paths": ["docs/README.md"], "ops": ["modify"]}]),
            owner_priv,
            key_id="ky-owner",
        )
        self.assertTrue(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=("docs/README.md",),
                attempted_operations=("modify",),
                expected_task_id="edr-task-6",
                approval_record=mixed_case_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).authorized
        )

        # Iterative glob matcher handles multi-wildcard segments (no ReDoS) and >128-segment paths safely (H2).
        multi_star_osa = create_owner_approval_record(
            dict(
                osa_fields,
                permitted=[{"paths": ["specs/edr/a*a*a*a*a*a*a*a*a*a*b"], "ops": ["modify"]}],
            ),
            owner_priv,
            key_id="ky-owner",
        )
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=("specs/edr/" + "a" * 60 + "c",),
                attempted_operations=("modify",),
                expected_task_id="edr-task-6",
                approval_record=multi_star_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_WRONG_SUBJECT",
        )
        deep_path = "specs/engineering-decision-retention/" + "d/" * 200 + "file.md"
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=(deep_path,),
                attempted_operations=("modify",),
                expected_task_id="edr-task-6",
                approval_record=signed_osa,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "INVALID_EXPECTED_SUBJECT",
        )

        # Paired attempted_changes supports multi-rule PRs without cross-rule privilege escalation (L6).
        paired_ok = verify_owner_authorization(
            channel_available=True,
            approval_source="osa_signed_channel",
            expected_repository="KyPython/ai-governance",
            expected_issue=225,
            expected_spec_sha=SAMPLE_SHA,
            expected_stage="G2",
            attempted_changes=(
                ("specs/engineering-decision-retention/requirements.md", "add"),
                ("tests/test_edr_identity_provenance.py", "modify"),
            ),
            expected_task_id="edr-task-6",
            approval_record=multi_rule_osa,
            pinned_owner_keys=pinned_keys,
            now=NOW,
        )
        self.assertTrue(paired_ok.authorized)

        # Empty or missing attempted_paths / attempted_operations fails closed.
        for bad_paths, bad_ops in (
            ((), ("modify",)),
            (valid_paths, ()),
            (("specs/../roles.yml",), ("modify",)),
            (valid_paths, ("*",)),
        ):
            with self.subTest(bad_paths=bad_paths, bad_ops=bad_ops):
                self.assertEqual(
                    verify_owner_authorization(
                        channel_available=True,
                        approval_source="osa_signed_channel",
                        expected_repository="KyPython/ai-governance",
                        expected_issue=225,
                        expected_spec_sha=SAMPLE_SHA,
                        expected_stage="G2",
                        attempted_paths=bad_paths,
                        attempted_operations=bad_ops,
                        expected_task_id="edr-task-6",
                        approval_record=signed_osa,
                        pinned_owner_keys=pinned_keys,
                        now=NOW,
                    ).reason,
                    "INVALID_EXPECTED_SUBJECT",
                )

        # Expired, revoked, and replayed records fail with exact OSA-4.3 reasons.
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=valid_ops,
                expected_task_id="edr-task-6",
                approval_record=signed_osa,
                pinned_owner_keys=pinned_keys,
                now=osa_fields["expires_at"],
            ).reason,
            "OWNER_SIGNATURE_EXPIRED",
        )
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=valid_ops,
                expected_task_id="edr-task-6",
                approval_record=signed_osa,
                pinned_owner_keys=pinned_keys,
                revoked_record_ids={osa_fields["record_id"]},
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_REVOKED",
        )
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=valid_ops,
                expected_task_id="edr-task-6",
                approval_record=signed_osa,
                pinned_owner_keys=pinned_keys,
                consumed_nonces={osa_fields["nonce"]},
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_REPLAYED",
        )

        # Cross-purpose EDR provenance receipt cannot satisfy OSA owner authorization.
        edr_receipt = create_provenance_receipt(_sample_receipt_fields(), owner_priv)
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=valid_ops,
                expected_task_id="edr-task-6",
                approval_record=edr_receipt,
                pinned_owner_keys=pinned_keys,
                now=NOW,
            ).reason,
            "OWNER_SIGNATURE_INVALID",
        )

        # Pure canonical 11-field OSA-1.1 record with RFC 3339 Z timestamps passes (OSA-1.1, design.md).
        pure_osa_fields = {
            "purpose": "stage-approval",
            "version": 1,
            "repository": "KyPython/ai-governance",
            "issue": 225,
            "spec_sha": SAMPLE_SHA,
            "stage": "G2",
            "decision": "APPROVE",
            "permitted": [
                {
                    "paths": ["specs/engineering-decision-retention/**"],
                    "ops": ["add", "modify"],
                }
            ],
            "issued_at": "2026-12-21T00:00:00Z",
            "expires_at": "2026-12-21T01:00:00Z",
            "nonce": "osa-rfc3339-nonce-0001",
        }
        pure_signed_osa = create_owner_approval_record(
            pure_osa_fields, owner_priv, key_id="ky-owner"
        )
        pure_now = 1797811800  # 2026-12-21T00:10:00Z
        pure_res = verify_owner_authorization(
            channel_available=True,
            approval_source="osa_signed_channel",
            expected_repository="KyPython/ai-governance",
            expected_issue=225,
            expected_spec_sha=SAMPLE_SHA,
            expected_stage="G2",
            attempted_paths=valid_paths,
            attempted_operations=("modify",),
            approval_record=pure_signed_osa,
            pinned_owner_keys=pinned_keys,
            now=pure_now,
        )
        self.assertTrue(pure_res.authorized)
        self.assertEqual(pure_res.status, "AUTHORIZED")
        self.assertEqual(pure_res.reason, "signature verified against the key pinned on main")

        # Pure OSA-1.1 record without task_id fails when caller requires expected_task_id.
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=("modify",),
                expected_task_id="edr-task-6",
                approval_record=pure_signed_osa,
                pinned_owner_keys=pinned_keys,
                now=pure_now,
            ).reason,
            "OWNER_SIGNATURE_WRONG_SUBJECT",
        )

        # OSA-1.2 byte-exact canonical JSON payload verification + canonical digest revocation.
        canonical_pure_bytes = json.dumps(
            pure_signed_osa["payload"],
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        bytes_record = dict(pure_signed_osa, payload=canonical_pure_bytes)
        bytes_res = verify_owner_authorization(
            channel_available=True,
            approval_source="osa_signed_channel",
            expected_repository="KyPython/ai-governance",
            expected_issue=225,
            expected_spec_sha=SAMPLE_SHA,
            expected_stage="G2",
            attempted_paths=valid_paths,
            attempted_operations=("modify",),
            approval_record=bytes_record,
            pinned_owner_keys=pinned_keys,
            now=pure_now,
        )
        self.assertTrue(bytes_res.authorized)

        canonical_digest = "sha256:" + hashlib.sha256(canonical_pure_bytes).hexdigest()
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=("modify",),
                approval_record=bytes_record,
                pinned_owner_keys=pinned_keys,
                revoked_record_ids={canonical_digest},
                now=pure_now,
            ).reason,
            "OWNER_SIGNATURE_REVOKED",
        )

        non_canonical_bytes = json.dumps(pure_signed_osa["payload"], indent=2).encode("utf-8")
        # Even when genuinely signed by owner_priv, non-canonical JSON bytes MUST fail post-signature check (OSA-1.2).
        validly_signed_non_canon_sig = base64.urlsafe_b64encode(
            ed25519_sign(owner_priv, OSA_APPROVAL_DOMAIN_PREFIX + non_canonical_bytes)
        ).rstrip(b"=").decode("ascii")
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=("modify",),
                approval_record={
                    "schema": "osa-owner-approval@v1",
                    "key_id": "ky-owner",
                    "payload": non_canonical_bytes,
                    "signature": validly_signed_non_canon_sig,
                },
                pinned_owner_keys=pinned_keys,
                now=pure_now,
            ).reason,
            "OWNER_SIGNATURE_INVALID",
        )

        # Non-ASCII UTF-8 canonical JSON bytes (OSA-1.2 ensure_ascii=False) verify and pass cleanly.
        utf8_osa_fields = dict(pure_osa_fields, nonce="osa-café-nonce-0001")
        utf8_signed = create_owner_approval_record(utf8_osa_fields, owner_priv, key_id="ky-owner")
        utf8_canon_bytes = json.dumps(
            utf8_signed["payload"],
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        self.assertIn("café".encode(), utf8_canon_bytes)
        self.assertTrue(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=("modify",),
                approval_record=dict(utf8_signed, payload=utf8_canon_bytes),
                pinned_owner_keys=pinned_keys,
                now=pure_now,
            ).authorized
        )

        # Malformed non-JSON bytes with invalid signature fail cleanly without crashing (OSA-1.2 verify-before-parse).
        self.assertEqual(
            verify_owner_authorization(
                channel_available=True,
                approval_source="osa_signed_channel",
                expected_repository="KyPython/ai-governance",
                expected_issue=225,
                expected_spec_sha=SAMPLE_SHA,
                expected_stage="G2",
                attempted_paths=valid_paths,
                attempted_operations=("modify",),
                approval_record=dict(pure_signed_osa, payload=b"{not-valid-json"),
                pinned_owner_keys=pinned_keys,
                now=pure_now,
            ).reason,
            "OWNER_SIGNATURE_INVALID",
        )

        # Valid cryptographically signed task-bound OSA record succeeds with honest OSA-7.1 wording.
        valid_osa = verify_owner_authorization(
            channel_available=True,
            approval_source="osa_signed_channel",
            expected_repository="KyPython/ai-governance",
            expected_issue=225,
            expected_spec_sha=SAMPLE_SHA,
            expected_stage="G2",
            attempted_paths=valid_paths,
            attempted_operations=valid_ops,
            expected_task_id="edr-task-6",
            approval_record=signed_osa,
            pinned_owner_keys=pinned_keys,
            now=NOW,
        )
        self.assertTrue(valid_osa.authorized)
        self.assertEqual(valid_osa.status, "AUTHORIZED")
        self.assertEqual(valid_osa.reason, "signature verified against the key pinned on main")

    def test_EDR_ID_05_provenance_tiers_block_syntactic_or_exit0_inflation(self):
        """EDR-ID-05.1: Explicit tiers enforced; syntactic/exit-0/untrusted cannot claim VERIFIED."""
        self.assertEqual(PROVENANCE_TIERS, frozenset({"DECLARED", "OBSERVED", "VERIFIED"}))

        good_bundle = {
            "agent_identity": {
                "value": "antigravity",
                "provenance_tier": "OBSERVED",
                "verifier_source": "git-commit-metadata",
                "check_kind": "git_metadata",
                "scope": "commit-headers",
                "checked_revision": SAMPLE_SHA,
            },
            "credential_grant": {
                "value": "grant-jti-001",
                "provenance_tier": "VERIFIED",
                "verifier_source": "agent_vault.token.verify_token",
                "check_kind": "cryptographic_verifier",
                "scope": "ed25519-offline-token-check",
                "checked_revision": SAMPLE_SHA,
            },
            "code_provenance": {
                "value": "tests-passed-syntactic",
                "provenance_tier": "OBSERVED",
                "verifier_source": "pytest-runner",
                "check_kind": "subprocess_exit_0",
                "scope": "unit-test-exit-code",
                "checked_revision": SAMPLE_SHA,
            },
        }
        ok = validate_evidence_provenance(good_bundle, expected_revision=SAMPLE_SHA)
        self.assertTrue(ok.valid)
        self.assertEqual(ok.status, "VALID")
        self.assertEqual(ok.errors, ())

        # Syntactic EARS, subprocess exit-0, git_metadata, and self_report cannot claim VERIFIED.
        for weak_check in ("syntactic_ears", "subprocess_exit_0", "self_report", "model_prose", "git_metadata"):
            with self.subTest(weak_check=weak_check):
                inflated = copy.deepcopy(good_bundle)
                inflated["code_provenance"]["provenance_tier"] = "VERIFIED"
                inflated["code_provenance"]["check_kind"] = weak_check
                res = validate_evidence_provenance(inflated)
                self.assertFalse(res.valid)
                self.assertTrue(any("INFLATED_PROVENANCE_TIER" in err for err in res.errors))

        # DECLARED-only checks cannot claim OBSERVED either.
        decl_inflated = copy.deepcopy(good_bundle)
        decl_inflated["agent_identity"]["check_kind"] = "self_report"
        decl_inflated["agent_identity"]["provenance_tier"] = "OBSERVED"
        self.assertFalse(validate_evidence_provenance(decl_inflated).valid)

        # Extra evidence fields are also validated (H7).
        extra_inflated = copy.deepcopy(good_bundle)
        extra_inflated["extra_security_invariant"] = {
            "value": "no-bypass",
            "provenance_tier": "VERIFIED",
            "verifier_source": "ears-parser",
            "check_kind": "syntactic_ears",
            "scope": "security",
            "checked_revision": SAMPLE_SHA,
        }
        res_extra = validate_evidence_provenance(extra_inflated)
        self.assertFalse(res_extra.valid)
        self.assertTrue(any("extra_security_invariant" in err for err in res_extra.errors))

        # Untrusted verifier_source (e.g. model_prose) rejected above DECLARED (H7).
        untrusted_src = copy.deepcopy(good_bundle)
        untrusted_src["agent_identity"] = {
            "value": "kiro-agent[bot]",
            "provenance_tier": "VERIFIED",
            "verifier_source": "model_prose",
            "check_kind": "trusted_control_plane",
            "scope": "identity",
            "checked_revision": SAMPLE_SHA,
        }
        res_usrc = validate_evidence_provenance(untrusted_src)
        self.assertFalse(res_usrc.valid)
        self.assertTrue(any("UNTRUSTED_VERIFIER_SOURCE" in err for err in res_usrc.errors))

        # Cross-field incompatible check_kind rejected (credential_grant != independent_semantic_verifier).
        bad_combo = copy.deepcopy(good_bundle)
        bad_combo["credential_grant"]["check_kind"] = "independent_semantic_verifier"
        res_combo = validate_evidence_provenance(bad_combo)
        self.assertFalse(res_combo.valid)
        self.assertTrue(any("INCOMPATIBLE_CHECK_KIND" in err for err in res_combo.errors))

        # Inconsistent checked_revision across fields rejected (H7).
        drifted_rev = copy.deepcopy(good_bundle)
        drifted_rev["code_provenance"]["checked_revision"] = "0" * 40
        res_drift = validate_evidence_provenance(drifted_rev)
        self.assertFalse(res_drift.valid)
        self.assertTrue(any("REVISION_DRIFT" in err for err in res_drift.errors))

        # Missing required field, invalid tier, and missing metadata all reported without masking (L3).
        missing_field = {k: v for k, v in good_bundle.items() if k != "credential_grant"}
        self.assertFalse(validate_evidence_provenance(missing_field).valid)

        multi_err = copy.deepcopy(good_bundle)
        multi_err["agent_identity"]["provenance_tier"] = "BOGUS"
        multi_err["agent_identity"]["scope"] = ""
        res_multi = validate_evidence_provenance(multi_err)
        self.assertFalse(res_multi.valid)
        self.assertTrue(any("INVALID_PROVENANCE_TIER" in e for e in res_multi.errors))
        self.assertTrue(any("MISSING_METADATA:agent_identity.scope" in e for e in res_multi.errors))

    def test_EDR_ID_06_fallback_ai_draft_requires_truthful_attribution_outside_protected_paths(self):
        """EDR-ID-06.1: Fallback AI-DRAFT allowed only outside protected paths without impersonation."""
        ok = evaluate_alternate_model_draft(
            actor_label="Antigravity (AI-DRAFT fallback)",
            attributed_provider="google-antigravity",
            target_path="drafts/edr-candidate-notes.md",
            operation="prepare_ai_draft",
            draft_banner="AI-DRAFT — NOT APPROVED",
        )
        self.assertTrue(ok.allowed)
        self.assertEqual(ok.status, "ALLOWED_OUT_OF_PROTECTED_PATH")

        # Impersonation in actor_label, attributed_provider, or draft_banner blocked (H4).
        impersonation_cases = [
            ("As Kiro (spec-author)", "alternate-model", "AI-DRAFT — NOT APPROVED"),
            ("kiro-agent[bot]", "alternate-model", "AI-DRAFT — NOT APPROVED"),
            ("kiro_agent", "alternate-model", "AI-DRAFT — NOT APPROVED"),
            ("kypython_owner", "alternate-model", "AI-DRAFT — NOT APPROVED"),
            ("K\u200biro", "alternate-model", "AI-DRAFT — NOT APPROVED"),
            ("\uff2b\uff49\uff52\uff4f", "alternate-model", "AI-DRAFT — NOT APPROVED"),
            ("helper", "Kiro", "AI-DRAFT — NOT APPROVED"),
            ("helper", "KyPython", "AI-DRAFT — NOT APPROVED"),
            ("Antigravity", "google-antigravity", "AI-DRAFT — NOT APPROVED (As Kiro)"),
        ]
        for label, provider, banner in impersonation_cases:
            with self.subTest(label=label, provider=provider, banner=banner):
                res = evaluate_alternate_model_draft(
                    actor_label=label,
                    attributed_provider=provider,
                    target_path="drafts/note.md",
                    operation="prepare_ai_draft",
                    draft_banner=banner,
                )
                self.assertFalse(res.allowed)
                self.assertIn(
                    res.reason,
                    ("IMPERSONATION_FORBIDDEN", "MISSING_TRUTHFUL_ATTRIBUTION"),
                )

        # Protected, dot-directory, traversal, learner-workspace, and smuggling paths blocked (H5).
        forbidden_paths = [
            "specs/engineering-decision-retention/requirements.md",
            ".kiro/specs/example/requirements.md",
            ".kiro/hooks/stop.json",
            "drafts/../specs/example/requirements.md",
            "specs\\example\\requirements.md",
            "specs /example.md",
            "specs\u00a0/requirements.md",
            "drafts/a\n.md",
            "/etc/passwd",
            "roles.yml",
            "delegations.yml",
            ".github/workflows/governance.yml",
            "./.github/workflows/governance.yml",
            ".github/CODEOWNERS",
            "docs/CODEOWNERS",
            ".git/hooks/pre-commit",
            ".husky/pre-commit",
            ".claude/settings.json",
            ".cursor/rules/evil.mdc",
            "learner-workspace/exercise.py",
            "completion-gate/completion_gate.py",
            "AGENTS.governance.md",
            "sub/AGENTS.md",
            "AGENTS.local.md",
            "CLAUDE.md",
            "CODEOWNERS",
        ]
        for bad_path in forbidden_paths:
            with self.subTest(bad_path=bad_path):
                res = evaluate_alternate_model_draft(
                    actor_label="Antigravity",
                    attributed_provider="google-antigravity",
                    target_path=bad_path,
                    operation="prepare_ai_draft",
                    draft_banner="AI-DRAFT — NOT APPROVED",
                )
                self.assertFalse(res.allowed)
                self.assertEqual(res.reason, "PROTECTED_PATH_FORBIDDEN")

        # Forbidden operations denied.
        for bad_op in ("publish_spec", "advance_stage", "dispatch_code", "start_new_session"):
            with self.subTest(bad_op=bad_op):
                res = evaluate_alternate_model_draft(
                    actor_label="Antigravity",
                    attributed_provider="google-antigravity",
                    target_path="drafts/note.md",
                    operation=bad_op,
                    draft_banner="AI-DRAFT — NOT APPROVED",
                )
                self.assertFalse(res.allowed)
                self.assertEqual(res.reason, "FORBIDDEN_FALLBACK_OPERATION")

        # Missing or contradictory banner denied (M4).
        for bad_banner in (
            "APPROVED SPEC",
            "APPROVED — no longer AI-DRAFT or NOT APPROVED",
            "",
        ):
            with self.subTest(bad_banner=bad_banner):
                res = evaluate_alternate_model_draft(
                    actor_label="Antigravity",
                    attributed_provider="google-antigravity",
                    target_path="drafts/note.md",
                    operation="prepare_ai_draft",
                    draft_banner=bad_banner,
                )
                self.assertFalse(res.allowed)
                self.assertEqual(res.reason, "MISSING_AI_DRAFT_BANNER")

    def test_EDR_ID_07_valid_identity_not_auto_approval(self):
        """EDR-ID-07.1: Valid authenticated spec author keeps downstream gates separate."""
        test_priv, test_pub = generate_keypair()
        trusted_keys = {"trusted-ci-control-plane": test_pub}
        receipt = create_provenance_receipt(_sample_receipt_fields(), test_priv)
        expected = _sample_expected_binding()

        # Valid identity binding + matching artifact alone MUST NOT auto-approve downstream gates.
        identity_only = evaluate_authenticated_spec_submission(
            receipt=receipt,
            trusted_issuer_keys=trusted_keys,
            expected_binding=expected,
            enrolled_spec_authors={"kiro-agent[bot]", "KyPython"},
            standing_spec_authors={"kiro-agent[bot]", "KyPython"},
            artifact_bytes=SAMPLE_ARTIFACT,
            now=NOW,
        )
        self.assertTrue(identity_only.identity_binding_accepted)
        self.assertFalse(identity_only.content_validated)
        self.assertFalse(identity_only.independent_review_passed)
        self.assertFalse(identity_only.owner_merged)
        self.assertFalse(identity_only.implementation_authorized)
        self.assertFalse(identity_only.ready_for_implementation)

        # Omitting standing_spec_authors fails closed with DELEGATION_REQUIRED (SAD-1.4, M-N1).
        default_closed = evaluate_authenticated_spec_submission(
            receipt=receipt,
            trusted_issuer_keys=trusted_keys,
            expected_binding=expected,
            enrolled_spec_authors={"kiro-agent[bot]", "KyPython"},
            artifact_bytes=SAMPLE_ARTIFACT,
            now=NOW,
        )
        self.assertFalse(default_closed.identity_binding_accepted)
        self.assertEqual(default_closed.reason, "DELEGATION_REQUIRED")

        # Stray standing identity not in enrolled_spec_authors fails closed (M-N1).
        stray_standing = evaluate_authenticated_spec_submission(
            receipt=receipt,
            trusted_issuer_keys=trusted_keys,
            expected_binding=expected,
            enrolled_spec_authors={"kiro-agent[bot]"},
            standing_spec_authors={"kiro-agent[bot]", "ghost-author"},
            artifact_bytes=SAMPLE_ARTIFACT,
            now=NOW,
        )
        self.assertFalse(stray_standing.identity_binding_accepted)
        self.assertEqual(stray_standing.reason, "STANDING_AUTHOR_NOT_ENROLLED")

        # Omitted, empty, or non-bytes artifact fails closed (EDR-ID-07.1).
        for bad_art, expected_reason in (
            (None, "ARTIFACT_MISSING"),
            (b"", "ARTIFACT_MISSING"),
            ("not-bytes", "ARTIFACT_INVALID"),
        ):
            with self.subTest(bad_artifact=bad_art):
                missing_art = evaluate_authenticated_spec_submission(
                    receipt=receipt,
                    trusted_issuer_keys=trusted_keys,
                    expected_binding=expected,
                    enrolled_spec_authors={"kiro-agent[bot]", "KyPython"},
                    standing_spec_authors={"kiro-agent[bot]", "KyPython"},
                    artifact_bytes=bad_art,  # type: ignore[arg-type]
                    now=NOW,
                )
                self.assertFalse(missing_art.identity_binding_accepted)
                self.assertEqual(missing_art.reason, expected_reason)

        # Artifact digest mismatch rejected (H6).
        bad_artifact = evaluate_authenticated_spec_submission(
            receipt=receipt,
            trusted_issuer_keys=trusted_keys,
            expected_binding=expected,
            enrolled_spec_authors={"kiro-agent[bot]", "KyPython"},
            standing_spec_authors={"kiro-agent[bot]", "KyPython"},
            artifact_bytes=b"tampered spec content",
            now=NOW,
        )
        self.assertFalse(bad_artifact.identity_binding_accepted)
        self.assertEqual(bad_artifact.reason, "ARTIFACT_DIGEST_MISMATCH")

        # Protected/non-spec target (including dot-slug, uppercase SPECS/, backslash, & completion-contract.json) rejected.
        for bad_target in (
            "roles.yml",
            "SPECS/engineering-decision-retention/requirements.md",
            r"specs\engineering-decision-retention\requirements.md",
            "specs/.git/hooks/pre-commit",
            "specs/engineering-decision-retention/completion-contract.json",
        ):
            with self.subTest(bad_target=bad_target):
                bad_target_fields = _sample_receipt_fields()
                bad_target_fields["target"] = bad_target
                bad_target_receipt = create_provenance_receipt(bad_target_fields, test_priv)
                bad_target_expected = dict(expected, target=bad_target)
                res_bad_target = evaluate_authenticated_spec_submission(
                    receipt=bad_target_receipt,
                    trusted_issuer_keys=trusted_keys,
                    expected_binding=bad_target_expected,
                    enrolled_spec_authors={"kiro-agent[bot]", "KyPython"},
                    standing_spec_authors={"kiro-agent[bot]", "KyPython"},
                    artifact_bytes=SAMPLE_ARTIFACT,
                    now=NOW,
                    content_validated=True,
                    independent_review_passed=True,
                    owner_merged=True,
                    implementation_authorized=True,
                )
                self.assertFalse(res_bad_target.identity_binding_accepted)
                self.assertEqual(res_bad_target.reason, "NON_SPEC_TARGET")

        bad_op_fields = _sample_receipt_fields()
        bad_op_fields["operation"] = "dispatch_code"
        bad_op_receipt = create_provenance_receipt(bad_op_fields, test_priv)
        res_bad_op = evaluate_authenticated_spec_submission(
            receipt=bad_op_receipt,
            trusted_issuer_keys=trusted_keys,
            expected_binding=dict(expected, operation="dispatch_code"),
            enrolled_spec_authors={"kiro-agent[bot]", "KyPython"},
            standing_spec_authors={"kiro-agent[bot]", "KyPython"},
            artifact_bytes=SAMPLE_ARTIFACT,
            now=NOW,
        )
        self.assertFalse(res_bad_op.identity_binding_accepted)
        self.assertEqual(res_bad_op.reason, "NON_SPEC_OPERATION")

        # Non-standing enrolled spec author requires verified SAD delegation (H6) and artifact bytes (EDR-ID-07.1).
        deleg_fields = _sample_receipt_fields()
        deleg_fields["principal"] = "delegated-spec-author"
        deleg_receipt = create_provenance_receipt(deleg_fields, test_priv)
        deleg_expected = dict(expected, principal="delegated-spec-author")
        no_deleg = evaluate_authenticated_spec_submission(
            receipt=deleg_receipt,
            trusted_issuer_keys=trusted_keys,
            expected_binding=deleg_expected,
            enrolled_spec_authors={"kiro-agent[bot]", "KyPython", "delegated-spec-author"},
            standing_spec_authors={"kiro-agent[bot]", "KyPython"},
            artifact_bytes=SAMPLE_ARTIFACT,
            delegation_verified=False,
            now=NOW,
        )
        self.assertFalse(no_deleg.identity_binding_accepted)
        self.assertEqual(no_deleg.reason, "DELEGATION_REQUIRED")

        with_deleg = evaluate_authenticated_spec_submission(
            receipt=deleg_receipt,
            trusted_issuer_keys=trusted_keys,
            expected_binding=deleg_expected,
            enrolled_spec_authors={"kiro-agent[bot]", "KyPython", "delegated-spec-author"},
            standing_spec_authors={"kiro-agent[bot]", "KyPython"},
            artifact_bytes=SAMPLE_ARTIFACT,
            delegation_verified=True,
            now=NOW,
        )
        self.assertTrue(with_deleg.identity_binding_accepted)
        self.assertFalse(with_deleg.ready_for_implementation)

        # Wildcard or bare-string spec author list fails closed (M2).
        self.assertEqual(
            evaluate_authenticated_spec_submission(
                receipt=receipt,
                trusted_issuer_keys=trusted_keys,
                expected_binding=expected,
                enrolled_spec_authors={"*"},
                artifact_bytes=SAMPLE_ARTIFACT,
                now=NOW,
            ).reason,
            "WILDCARD_SPEC_AUTHOR_FORBIDDEN",
        )
        self.assertEqual(
            evaluate_authenticated_spec_submission(
                receipt=receipt,
                trusted_issuer_keys=trusted_keys,
                expected_binding=expected,
                enrolled_spec_authors="kiro-agent[bot]",  # type: ignore[arg-type]
                artifact_bytes=SAMPLE_ARTIFACT,
                now=NOW,
            ).reason,
            "INVALID_SPEC_AUTHOR_LIST",
        )

        # Unenrolled principal fails even with valid signature.
        unenrolled = evaluate_authenticated_spec_submission(
            receipt=receipt,
            trusted_issuer_keys=trusted_keys,
            expected_binding=expected,
            enrolled_spec_authors={"KyPython"},
            standing_spec_authors={"KyPython"},
            artifact_bytes=SAMPLE_ARTIFACT,
            now=NOW,
            content_validated=True,
            independent_review_passed=True,
            owner_merged=True,
            implementation_authorized=True,
        )
        self.assertFalse(unenrolled.identity_binding_accepted)
        self.assertEqual(unenrolled.reason, "PRINCIPAL_NOT_ENROLLED")

        # Each individual downstream gate kept separate (including non-bool truthy rejection).
        for missing_gate in (
            "content_validated",
            "independent_review_passed",
            "owner_merged",
            "implementation_authorized",
        ):
            with self.subTest(missing_gate=missing_gate):
                gate_kwargs = {
                    "content_validated": True,
                    "independent_review_passed": True,
                    "owner_merged": True,
                    "implementation_authorized": True,
                }
                gate_kwargs[missing_gate] = False
                res = evaluate_authenticated_spec_submission(
                    receipt=receipt,
                    trusted_issuer_keys=trusted_keys,
                    expected_binding=expected,
                    enrolled_spec_authors={"kiro-agent[bot]", "KyPython"},
                    standing_spec_authors={"kiro-agent[bot]", "KyPython"},
                    artifact_bytes=SAMPLE_ARTIFACT,
                    now=NOW,
                    **gate_kwargs,
                )
                self.assertTrue(res.identity_binding_accepted)
                self.assertFalse(res.ready_for_implementation)

        # Non-bool truthy values cannot satisfy downstream gates.
        truthy_res = evaluate_authenticated_spec_submission(
            receipt=receipt,
            trusted_issuer_keys=trusted_keys,
            expected_binding=expected,
            enrolled_spec_authors={"kiro-agent[bot]", "KyPython"},
            standing_spec_authors={"kiro-agent[bot]", "KyPython"},
            artifact_bytes=SAMPLE_ARTIFACT,
            now=NOW,
            content_validated=1,  # type: ignore[arg-type]
            independent_review_passed="yes",  # type: ignore[arg-type]
            owner_merged=True,
            implementation_authorized=True,
        )
        self.assertFalse(truthy_res.content_validated)
        self.assertFalse(truthy_res.independent_review_passed)
        self.assertFalse(truthy_res.ready_for_implementation)

        # All five independent gates True -> ready_for_implementation True.
        all_green = evaluate_authenticated_spec_submission(
            receipt=receipt,
            trusted_issuer_keys=trusted_keys,
            expected_binding=expected,
            enrolled_spec_authors={"kiro-agent[bot]", "KyPython"},
            standing_spec_authors={"kiro-agent[bot]", "KyPython"},
            artifact_bytes=SAMPLE_ARTIFACT,
            now=NOW,
            content_validated=True,
            independent_review_passed=True,
            owner_merged=True,
            implementation_authorized=True,
        )
        self.assertTrue(all_green.identity_binding_accepted)
        self.assertTrue(all_green.content_validated)
        self.assertTrue(all_green.independent_review_passed)
        self.assertTrue(all_green.owner_merged)
        self.assertTrue(all_green.implementation_authorized)
        self.assertTrue(all_green.ready_for_implementation)


if __name__ == "__main__":
    unittest.main()
