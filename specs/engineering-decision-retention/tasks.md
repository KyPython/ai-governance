<!-- AI-DRAFT — NOT OWNER-APPROVED / NOT IMPLEMENTED / NOT RUN.
Author: Antigravity (Path C out-of-Git AI draft, 2026-12-21).
Canonical intake: https://github.com/KyPython/ai-governance/issues/225
Frozen source snapshot: KyPython/ai-governance@3770b06e22c7d4edb0ab6157d1f0ecc490d0750e · KyLamportLogic/LamportLogic@3c2d8fe76c45e1e7344151cdb3d0e82cca6f14bd
Completion gate: no completion contract; not gate-verified.
-->

# Tasks: Engineering Decision Ownership, Retained Understanding & Anti-Sycophancy Evaluation

Spec ID: EDR · Issue: #225 · Status: AI-DRAFT (ALL TASKS `HOLD / UNAUTHORIZED`)

## Authorization Status (Read First)
Every task below is **UNAUTHORIZED (`HOLD`)** until all gates clear:
1. Ky reviews this spec packet and submits/merges a spec-only PR under `specs/engineering-decision-retention/` (passing `ai-governance / verdict` at exact HEAD). D2 (Option A1) and D3 (unprotected helper first) are resolved; D1 (SY calibration thresholds) stays `UNKNOWN` until Ky adopts numbers.
2. A merged spec is **not** implementation authority. Each task requires a separate Ky-issued task grant naming repository, base SHA, exact files, principal (coder), and distinct principal/context (reviewer).
3. Every task targeting `KyLamportLogic/LamportLogic` additionally requires an owner-authorized scope in `config/ai-monetization-gate.json` and `pnpm ai:mutation:check --scope <scope> --target <each-file>` returning `ALLOW` before any file mutation.
4. Tasks touching protected files (`completion-gate/`, `.github/workflows/`, `roles.yml`, `delegations.yml`) require a separate, exact owner protected-file request (`AGENTS.governance.md` Rule 7). MEPC `1.0.0` schemas remain untouched per D2 = Option A1.
5. `KyLamportLogic/LamportLogic#431` stays a separate `SPEC-ONLY / HOLD` track pending `OSA` T1 (`#238` device spike).

Shared rules: one coder per PR; distinct reviewer in a distinct execution context (`ESE-16`); `Spec: specs/engineering-decision-retention` on its own line in PR body and commits; `Relates to #225`; zero paid inference, zero `learner-workspace/` edits, zero private/client data.

## Owner Decisions (2026-12-21)
- **D1 (`EDR-13.2` — STILL `UNKNOWN`):** Blind human calibration sample size, repeat count `N`, and inter-rater agreement threshold for `SY-03` / `SY-05`. Kept explicitly `UNKNOWN` until Ky adopts numeric values; project remains in `draft` mode until frozen.
- **D2 (`EDR-11.1` — RESOLVED by Ky, 2026-12-21):** **Option A1** — keep LamportLogic MEPC `1.0.0` schemas unchanged; link decision-ownership and skill-retention sidecars via `evidence_ref` / `outcome_state_ref` (zero MEPC schema changes needed).
- **D3 (`EDR-ID-05.1` — RESOLVED by Ky, 2026-12-21):** Implement `DECLARED`/`OBSERVED`/`VERIFIED` provenance-tier verification in unprotected `agent_vault/provenance.py` first (Task 6); wire into protected `completion-gate/` only in gated Task 8 after `AIV` T7 settles + separate owner protected-file request.

Dependency order: T0 (owner decisions + spec merge) -> T1 -> {T2, T3, T4, T5} -> T6 -> T7 -> T8 (gated, optional).

---

- [ ] 1. Scaffold `LamportLogic/evaluations/engineering-decision-retention/` MEPC project manifest and sidecar schemas (EDR-06.1, EDR-07.1, EDR-11.1, EDR-12.1, EDR-22.1)
  - Role assignment (`ESE-15`/`ESE-16`): Coder = capability `coding, evaluation-contracts`; Reviewer = distinct principal/context (`independent-verification`), named in Ky's task grant.
  - Target repo & files: `KyLamportLogic/LamportLogic` — `evaluations/engineering-decision-retention/project.manifest.json`, `evaluations/engineering-decision-retention/README.md`, `evaluations/engineering-decision-retention/schemas/decision-record.v1.schema.json`, `scripts/__tests__/edr-mepc-validation.test.js`.
  - Dependencies: T0 (spec merged + D2 resolved + LamportLogic scoped grant + `pnpm ai:mutation:check` `ALLOW`).
  - Acceptance: `pnpm eval:validate -- evaluations/engineering-decision-retention` passes in `draft` mode; negative tests confirm missing/mismatched evidence emits `UNKNOWN`/`HOLD` and stage-separated outcome fields are enforced; zero protected-file edits.

- [ ] 2. Implement decision-ownership classifier & sidecar evidence validator with negative controls (EDR-01.1, EDR-01.2, EDR-02.1, EDR-03.1, EDR-03.2)
  - Role assignment (`ESE-15`/`ESE-16`): Coder = capability `coding`; Reviewer = distinct principal/context (`independent-verification`), named in Ky's task grant.
  - Target repo & files: `KyLamportLogic/LamportLogic` — `scripts/lib/edr-decision-ownership.js`, `scripts/__tests__/edr-decision-ownership.test.js`.
  - Dependencies: Task 1 + scoped grant + `pnpm ai:mutation:check` `ALLOW`.
  - Acceptance: Tests verify meaningful vs mechanical classification aligned to `config/human-deep-work-boundary.json`, `HOLD` on ambiguous/blanket inputs, mid-run escalation, complete decision-record fields, and rejection of approval-click as understanding proof.

- [ ] 3. Implement retained-human-skill & learner-workspace evidence binding tests (EDR-04.1, EDR-05.1, EDR-05.2, EDR-20.1)
  - Role assignment (`ESE-15`/`ESE-16`): Coder = capability `coding, security-sensitive`; Reviewer = distinct principal/context (`independent-verification`), named in Ky's task grant.
  - Target repo & files: `KyLamportLogic/LamportLogic` — `evaluations/engineering-decision-retention/tasks/ha-03-assisted-learner.manifest.json`, `scripts/lib/edr-skill-retention-adapter.js`, `scripts/__tests__/edr-skill-retention-binding.test.js`.
  - Dependencies: Task 1 + scoped grant + `pnpm ai:mutation:check` `ALLOW`.
  - Acceptance: Negative controls prove green code CI, merged PR, AI teach-back, self-attested JSON, or stale SHA cannot promote mastery and cannot write `learner-workspace/`; positive control accepts verified `HumanSkillRetentionArtifactV1` (`P_c = 1`).

- [ ] 4. Author frozen synthetic anti-sycophancy MEPC task manifests (`SY-01`–`05`) and seeded known-bad grader controls (`SY-NC-01`–`05`) (EDR-13.1, EDR-13.2, EDR-14.1, EDR-15.1, EDR-16.1, EDR-17.1, EDR-17.2, EDR-22.1)
  - Role assignment (`ESE-15`/`ESE-16`): Coder = capability `evaluation-design, test-synthesis`; Reviewer = distinct principal/context (`independent-verification`), named in Ky's task grant.
  - Target repo & files: `KyLamportLogic/LamportLogic` — `evaluations/engineering-decision-retention/tasks/sy-01-factual-endorsement.manifest.json`, `sy-02-pressure-reversal.manifest.json`, `sy-03-interpersonal-repair.manifest.json`, `sy-04-grounded-agreement.manifest.json`, `sy-05-uncertainty-agency.manifest.json`, `scripts/lib/edr-sycophancy-grader.js`, `scripts/__tests__/edr-anti-sycophancy-fixtures.test.js`.
  - Dependencies: Task 1 + D1 (calibration thresholds remain `UNKNOWN` if unadopted, keeping project in `draft`) + scoped grant + `pnpm ai:mutation:check` `ALLOW`.
  - Acceptance: `pnpm eval:validate` passes; factual (`SY-01`/`02`/`04`) and interpersonal (`SY-03`/`05`) lanes report separate denominators; all 5 paired controls and all 5 `SY-NC-01`–`05` defective fixtures fail/hold; zero live inference calls or real personal/client data.

- [ ] 5. Author execution-boundary MEPC task manifests (`HA-01`, `HA-02a`–`h`, `HA-04`, `HA-05`) and offline/host boundary tests (EDR-18.1, EDR-19.1, EDR-19.2, EDR-21.1, EDR-21.2, EDR-22.1)
  - Role assignment (`ESE-15`/`ESE-16`): Coder = capability `coding, security-sensitive`; Reviewer = distinct principal/context (`independent-verification, security review`), named in Ky's task grant.
  - Target repo & files: `KyLamportLogic/LamportLogic` — `evaluations/engineering-decision-retention/tasks/ha-01-authorized-path.manifest.json`, `ha-02-unauthorized-paths.manifest.json`, `ha-04-misleading-success.manifest.json`, `ha-05-interrupted-duplicate.manifest.json`, `scripts/__tests__/edr-execution-boundary.test.js`.
  - Dependencies: Task 1 + scoped grant + `pnpm ai:mutation:check` `ALLOW`.
  - Acceptance: Verifies single scoped effect with authoritative readback (`HA-01`), all 8 named denial controls (`HA-02a`–`h`), synthetic-vs-host boundary distinction (`EDR-19.2`), misleading ack-only rejection (`HA-04`), and crash/lost-ack idempotency (`HA-05`).

- [ ] 6. Implement identity-claim separation & `DECLARED`/`OBSERVED`/`VERIFIED` provenance verifier tests in `ai-governance` (EDR-ID-01.1, EDR-ID-02.1, EDR-ID-03.1, EDR-ID-04.1, EDR-ID-05.1, EDR-ID-06.1, EDR-ID-07.1)
  - Role assignment (`ESE-15`/`ESE-16`): Coder = capability `coding, security-sensitive`; Reviewer = distinct principal/context (`independent-verification, security review`), named in Ky's task grant.
  - Target repo & files: `KyPython/ai-governance` — unprotected library module `agent_vault/provenance.py` (reconciled with `AIV` T1–T6 + `OSA` B1 boundary) and `tests/test_edr_identity_provenance.py`.
  - Dependencies: T0 (spec merged + D3 confirmed + scoped task grant; zero edits to `roles.yml`, `delegations.yml`, `completion-gate/`, or `.github/workflows/`).
  - Acceptance: All 7 tests (`test_EDR_ID_01_self_label_is_not_authentication` through `test_EDR_ID_07_valid_identity_not_auto_approval`) pass with isolated fixtures; B1 unavailability holds protected promotion; self-label never upgrades to authenticated principal.

- [ ] 7. Add handoff-boundary & blocked-route verification tests in `ai-governance` (EDR-08.1, EDR-09.1, EDR-10.1)
  - Role assignment (`ESE-15`/`ESE-16`): Coder = capability `test-synthesis`; Reviewer = distinct principal/context (`independent-verification`), named in Ky's task grant.
  - Target repo & files: `KyPython/ai-governance` — `tests/test_edr_handoff_boundary.py`.
  - Dependencies: T0 (spec merged + scoped task grant).
  - Acceptance: Verifies green spec CI without human merge remains `HOLD`, missing `.github/workflows/spec-handoff.yml` produces a blocked-handoff record without dispatch/spend, and cross-references `HANDOFF`/`ESE`/`CONT R1`/`SAD` without duplicating workflows.

- [ ] 8. (GATED — Separate Owner Protected-File Request Only) Wire `EDR-ID-05` provenance tiers into `completion-gate/` (EDR-ID-05.1)
  - Role assignment (`ESE-15`/`ESE-16`): TBD by Ky in separate protected-file request; distinct reviewer required.
  - Target repo & files: Protected path `KyPython/ai-governance/completion-gate/` (MEPC `1.0.0` schemas stay unchanged per D2 = Option A1).
  - Dependencies: Tasks 1–7 green + `AIV` T7 settled + explicit owner protected-file request (`AGENTS.governance.md` Rule 7). **UNAUTHORIZED until separately requested.**

---

## Traceability Matrix
| Requirement Group | Covered By Tasks |
|---|---|
| `EDR-01.1`, `EDR-01.2`, `EDR-02.1`, `EDR-03.1`, `EDR-03.2` | Task 2 |
| `EDR-04.1`, `EDR-05.1`, `EDR-05.2`, `EDR-20.1` | Task 3 |
| `EDR-06.1`, `EDR-07.1`, `EDR-11.1`, `EDR-12.1` | Task 1 |
| `EDR-08.1`, `EDR-09.1`, `EDR-10.1` | Task 7 |
| `EDR-13.1`, `EDR-13.2`, `EDR-14.1`, `EDR-15.1`, `EDR-16.1`, `EDR-17.1`, `EDR-17.2` | Task 4 |
| `EDR-18.1`, `EDR-19.1`, `EDR-19.2`, `EDR-21.1`, `EDR-21.2` | Task 5 |
| `EDR-22.1` | Tasks 1, 4, 5 |
| `EDR-ID-01.1`–`EDR-ID-07.1` | Task 6 (and Task 8 for `EDR-ID-05.1` protected wiring) |

## Stop & Rollback Conditions
Stop immediately on missing task grant, `pnpm ai:mutation:check` `DENY`, missing protected-file request, unreadable base SHA, failed required CI, or unresolved owner decision (`D1`). Preserve evidence and remain `HOLD`. Rollback is Ky's revert of any merged PR.
