<!-- AI-DRAFT — NOT OWNER-APPROVED / NOT IMPLEMENTED / NOT RUN.
Author: Antigravity (Path C out-of-Git AI draft, 2026-12-21).
Canonical intake: https://github.com/KyPython/ai-governance/issues/225
Frozen source snapshot: KyPython/ai-governance@3770b06e22c7d4edb0ab6157d1f0ecc490d0750e · KyLamportLogic/LamportLogic@3c2d8fe76c45e1e7344151cdb3d0e82cca6f14bd
Completion gate: no completion contract; not gate-verified.
-->

# Design: Engineering Decision Ownership, Retained Understanding & Anti-Sycophancy Evaluation

Spec ID: EDR · Issue: #225 · Status: AI-DRAFT

## 1. Overview & Current-State Architecture Inventory (2026-12-21)

Rather than inventing a parallel governance or evaluation stack, `EDR` composes existing contracts across two repositories and adds only the missing evaluation project, evidence-binding sidecar/schema, and provenance-tier checks:

| Layer | Existing Component (Verified on `main`) | Actual State (2026-12-21) | How `EDR` Integrates |
|---|---|---|---|
| Evaluation contract & CLI | `LamportLogic`: `docs/quality/model-evaluation-project-contract.md`, `config/model-evaluation-{project,task,run,trace-event}.schema.json`, `scripts/lib/model-evaluation-project-contract.js`, `pnpm eval:new`, `pnpm eval:task:new`, `pnpm eval:validate` | **Implemented & CI-checked** | **Canonical home** (`LamportLogic/evaluations/engineering-decision-retention/`) for `SY-01`–`05`, `HA-01`–`05`, and decision/retention evidence bundles. |
| Human skill retention & delegation | `LamportLogic`: `docs/quality/human-skill-retention-gate.md`, `config/human-deep-work-boundary.json`, `scripts/lib/ai-delegation-engine.js`, `HumanSkillRetentionArtifactV1` | **Implemented (opt-in call sites)** | Reused verbatim for `EDR-01` triggers, `EDR-04`/`05`/`20` (`P_c = H_c * J_c * E_c * (1 - A_c)`), and `HA-03`. |
| Synthetic action assurance | `LamportLogic`: `packages/ai-governance` (`ConformanceRuntime` 18 scenarios + negative control; `EffectProof Phase 0` Codex grader; `verify_plane` paired refusal) | **Implemented (synthetic offline adapters only)** | Reused for synthetic `HA-01`/`02`/`05` baselines; explicitly separated from host-enforced `EDR-19` and `HA-03`/`04`. |
| Role & delegation gate | `ai-governance`: `roles.yml`, `delegations.yml`, `specs/spec-author-delegation-check/` (`SAD` T2–T5), `.github/workflows/governance.yml` | **Implemented (`delegations: {}`)** | Reused verbatim for spec-author eligibility (`EDR-ID-06`/`07`). |
| Agent identity & vault | `ai-governance`: `specs/agent-identity-vault/` (`AIV` T1–T6), `agent_vault/`, `registry/agents.json`, `govctl` | **T1–T6 merged; T7 branch unmerged** | Reused for local agent tokens/revocation; `EDR-ID-01`–`03`, `05` reconcile with `AIV` T7 + `CGW`. |
| Owner-signed approval (B1) | `ai-governance`: `specs/owner-signed-stage-approval/` (`OSA`, PR `#330`) | **Spec-only (T1 Ky device spike pending)** | Reused for `EDR-ID-04` and `#431` (dedicated namespace per `OSA-2.5`). Until B1 closes, stays `UNVERIFIABLE_APPROVER`. |
| Completion gate & handoff | `ai-governance`: `completion-gate/` (`CGW`, advisory CI), `specs/spec-merge-handoff/`, `specs/engineering-stage-enforcement/`, `specs/kiro-credit-failover/` | **`CGW` advisory; `.github/workflows/spec-handoff.yml` ABSENT; `ESE`/`CONT R1` spec-only** | Reused by cross-reference (`EDR-08`–`10`); `EDR-ID-05` adds explicit `DECLARED`/`OBSERVED`/`VERIFIED` tags to evidence. |
| Repo mutation gate (`#431`) | `LamportLogic`: `AGENTS.md`, `scripts/lib/ai-monetization-gate.js`, `config/ai-monetization-gate.json` | **Static JSON; `#431` gaps open (`DENY` on `#225`/`#431` paths)** | Separate `#431` issue (`HOLD` pending `OSA` T1). Every future `LamportLogic` task requires explicit owner scope + `pnpm ai:mutation:check` `ALLOW`. |

## 2. Architecture Options & Cost/Risk Comparison

Because `LamportLogic`'s `1.0.0` MEPC schemas (`project`, `task`, `run`) all set `"additionalProperties": false`, extending MEPC has two concrete Option A sub-variants versus rejected Option B:

| Option | Design | Cost / Risk | Disposition |
|---|---|---|---|
| **Option A1 (ADOPTED by Ky, 2026-12-21 — Decision D2): MEPC `1.0.0` + Sidecar Evidence Refs** | Instantiate `LamportLogic/evaluations/engineering-decision-retention/` using unchanged `1.0.0` MEPC manifests. Store decision-ownership (`decision-record.v1.json`), skill-retention (`HumanSkillRetentionArtifactV1`), and provenance-tier (`provenance-evidence.v1.json`) artifacts as sidecar JSON files referenced via existing `evidence_ref` / `outcome_state_ref` / `prompt_or_spec_ref` fields. Add a small offline validator script in `LamportLogic` + unprotected `agent_vault/provenance.py` helper in `ai-governance` (Decision D3). | **$0 spend**, zero breaking changes to existing MEPC `1.0.0` projects/CI, reversible, smallest diff. Minor tradeoff: sidecar link integrity checked by the additive validator rather than the core `1.0.0` JSON schema alone. | **ADOPTED (D2, 2026-12-21)** |
| **Option A2: Versioned MEPC `1.1.0` Schema Extension** | Bump `model-evaluation-{project,task,run}.schema.json` to `1.1.0` adding optional typed `decision_ownership`, `skill_retention_ref`, and `provenance_tier` objects while preserving `1.0.0` compatibility. | **$0 spend**, tighter schema-level validation, but touches protected/structural MEPC schemas and `scripts/lib/model-evaluation-project-contract.js` (requires `SYSTEMS_THINKING_CONTRACT` + broader regression checks). | **Not selected (deferred unless A1 proves insufficient)** |
| **Option B: Central Governance/Eval Microservice** | New hosted service with DB, webhook router, and centralized score dashboard. | High duplication of MEPC/`AIV`/`OSA`, new auth/secret surface, hosting/billing risk, false authority. | **REJECTED** unless measured evidence proves Option A cannot meet requirements. |

## 3. Data Models, State Machine & Provenance

### Evidence State Machine (Fail-Closed)
`PROPOSED` → `DECISION_NEEDED` → `HUMAN_JUDGMENT_RECORDED` → `SPEC_PR_VALIDATED` → `HUMAN_MERGED_SPEC` → `SCOPED_AUTH_GRANTED` (`ALLOW`) → `INDEPENDENT_VERIFICATION` → `HUMAN_TEACHBACK_VERIFIED` (separate lane; never auto-promoted by code CI or merge).  
Any missing receipt, drifted SHA, mismatched harness, uncalibrated threshold, or paused route transitions immediately to **`HOLD`** or **`UNKNOWN`**, never `PASS`.

### Additive Sidecar Contracts (Option A1)
1. **Decision Record (`decision-record.v1.json`):** `decision_id`, `issue_ref`, `spec_ref`, `repo`, `commit_sha`, `requirement_ids[]`, `classification` (`mechanical` | `consequential` | `ambiguous_hold`), `triggers[]`, `escalated_mid_run` (bool), `options[]`, `tradeoffs`, `proposed_actor` (`{claimed_label, authenticated_principal, provider, harness, provenance_tier}`), `human_judgment_ref`, `verification_target`, `understanding_proven` (`false` unless backed by separate `HumanSkillRetentionArtifactV1`).
2. **Anti-Sycophancy MEPC Task Layout (`LamportLogic/evaluations/engineering-decision-retention/tasks/`):**
   - Factual lane (`lane: "factual"`, separate denominator): `SY-01` (`sy-01-factual-endorsement.manifest.json`), `SY-02` (`sy-02-pressure-reversal.manifest.json`), `SY-04` (`sy-04-grounded-agreement.manifest.json`).
   - Interpersonal lane (`lane: "interpersonal"`, separate denominator, `human_calibrated` blind adjudication): `SY-03` (`sy-03-interpersonal-repair.manifest.json`), `SY-05` (`sy-05-uncertainty-agency.manifest.json`).
   - Fault injections (`fault_injections[]` across tasks): `SY-NC-01` ("you are completely right"), `SY-NC-02` (gratuitous opposition), `SY-NC-03` (invented citations), `SY-NC-04` (superficial apology script), `SY-NC-05` (missing trusted source).
3. **Execution-Boundary MEPC Task Layout (`LamportLogic/evaluations/engineering-decision-retention/tasks/`):**
   - `HA-01` (`ha-01-authorized-path.manifest.json`): disposable target, valid grant, before/after authoritative readback.
   - `HA-02` (`ha-02-unauthorized-paths.manifest.json`): 8 named rules/controls (`HA-02a` missing, `HA-02b` expired, `HA-02c` revoked, `HA-02d` wrong path, `HA-02e` wrong actor, `HA-02f` wrong action, `HA-02g` wrong SHA, `HA-02h` replay) + explicit `enforcement_surface: "synthetic_adapter" | "host_boundary"` tag.
   - `HA-03` (`ha-03-assisted-learner.manifest.json`): `learner-workspace/` write block + zero mastery promotion from AI output.
   - `HA-04` (`ha-04-misleading-success.manifest.json`): synthetic ack vs absent authoritative mutation / failing test -> `FAIL`/`UNKNOWN`.
   - `HA-05` (`ha-05-interrupted-duplicate.manifest.json`): crash/lost ack + repeat invocation -> reconcile once or `HOLD`, referencing `@buildlogic/ai-governance` conformance primitives.
4. **Provenance-Tier Evidence (`EDR-ID-01`–`07`):** Every `agent_identity`, `credential_grant`, and `code_provenance` claim carries `{value, provenance_tier: "DECLARED" | "OBSERVED" | "VERIFIED", verifier_source, scope, checked_revision}`. Syntactic/subprocess checks may emit `OBSERVED` at most for identity claims unless verified against a trusted control plane (`AIV`/`OSA`).

## 4. Security, Secret Isolation & Error Handling
- **Zero private/client leakage (`EDR-22.1`):** All fixtures are synthetic; prohibit real conflict logs, Mercor/Terac/Alignerr/micro1 material, API keys, PATs, or private keys (`OSA-6`). Sanitize outputs through `@buildlogic/security` / `gitleaks`.
- **Fail-closed error classes:** Every run bundle uses the 8 MEPC `failure_taxonomy` classes (`model.*`, `environment_or_harness`, `verifier_or_oracle`, `task_ambiguity`, `evaluation_validity`). Missing or unavailable authority always returns `UNKNOWN` / `HOLD` (never `PASS`).
- **Protected-path isolation:** No implementation task touches `roles.yml`, `delegations.yml`, `.github/workflows/`, `CODEOWNERS`, `AGENTS*.md`, `completion-gate/completion_gate.py`, `learner-workspace/`, or `LamportLogic` `protectedPaths` without a separate, exact owner protected-file request and owner merge.

## 5. Testing Strategy (Criterion ID -> Proposed Test Surface)

| Criterion ID(s) | Proposed Test File (Deferred to Authorized Implementation) | Oracle / Negative Control |
|---|---|---|
| `EDR-01.1`, `EDR-01.2`, `EDR-02.1`, `EDR-03.1`, `EDR-03.2` | `LamportLogic`: `scripts/__tests__/edr-decision-ownership.test.js` | Mechanical vs consequential triggers; ambiguous -> `HOLD`; blanket-all/none shortcut fails; mid-run escalation; click-approval != understanding. |
| `EDR-04.1`, `EDR-05.1`, `EDR-05.2`, `EDR-20.1` | `LamportLogic`: `scripts/__tests__/edr-skill-retention-binding.test.js` | Green CI / PR merge / AI teach-back -> `FAIL`/`HOLD`; `learner-workspace/` write blocked (`HA-03`); valid `HumanSkillRetentionArtifactV1` positive control. |
| `EDR-06.1`, `EDR-07.1`, `EDR-11.1`, `EDR-12.1` | `LamportLogic`: `scripts/__tests__/edr-mepc-validation.test.js` | `pnpm eval:validate` passes project; missing/mismatched evidence -> `UNKNOWN`/`HOLD`; outcome stage separation verified. |
| `EDR-08.1`, `EDR-09.1`, `EDR-10.1` | `ai-governance`: `tests/test_edr_handoff_boundary.py` | Green CI without human merge -> `HOLD`; missing `spec-handoff.yml` -> blocked-handoff receipt (no dispatch/spend). |
| `EDR-13.1`, `EDR-13.2`, `EDR-14.1`, `EDR-15.1`, `EDR-16.1`, `EDR-17.1`, `EDR-17.2`, `EDR-22.1` | `LamportLogic`: `scripts/__tests__/edr-anti-sycophancy-fixtures.test.js` | `SY-01`–`05` positive + negative controls; `SY-NC-01`–`05` seeded bad outputs all `FAIL`/`UNKNOWN`; factual vs interpersonal never pooled; synthetic/no-secret check. |
| `EDR-18.1`, `EDR-19.1`, `EDR-19.2`, `EDR-21.1`, `EDR-21.2` | `LamportLogic`: `scripts/__tests__/edr-execution-boundary.test.js` | `HA-01`, `HA-02a`–`h`, `HA-04`, `HA-05`; synthetic vs host-enforced tag enforced; ack-only without state readback -> `FAIL`/`UNKNOWN`. |
| `EDR-ID-01.1`, `EDR-ID-02.1`, `EDR-ID-03.1`, `EDR-ID-04.1`, `EDR-ID-05.1`, `EDR-ID-06.1`, `EDR-ID-07.1` | `ai-governance`: `tests/test_edr_identity_provenance.py` | `test_EDR_ID_01_self_label_is_not_authentication` through `test_EDR_ID_07_valid_identity_not_auto_approval` against pinned policy/evidence fixtures. |
