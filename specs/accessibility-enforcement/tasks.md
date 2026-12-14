# Accessibility & Diff-Hygiene Enforcement — Tasks

**Spec ID: A11Y**
**Location:** `specs/accessibility-enforcement/`
**Status:** Post-audit reconciled review draft for Ky (2026-12-14). Prior Kiro text/amendments reconciled on 2026-12-13; audit blockers P0–P2 resolved below pending Ky sign-off and authorized spec PR.

All tasks require Ky's reconciliation and approval of this spec before any implementation begins (A11Y-8.1). Implementation further requires separate authorization. Each commit and PR body must include on its own line:

```
Spec: specs/accessibility-enforcement
```

Tasks are numbered consecutively (1 through N) across all phases. All cross-references use these numbers. Home-repo coding tasks must never edit files under `specs/`. External-repo work is listed as a local owner dependency, not a home-repo coding task.

---

## Phase 0 — Spec Reconciliation (Pre-Implementation Gate)

**Task 1** — Ky reviews and signs off on this 2026-12-14 post-audit reconciled revision of `requirements.md`, `design.md`, and `tasks.md` against the brief, `governance.yml` rules, `Spec ID: OSA`, and OD-1 through OD-4 (updating Ky's earlier approval of the 2026-12-13 baseline). Dispositions to confirm or resolve before Phase 1 may begin: (A11Y-2.5) coverage table completeness in design.md; (A11Y-3.1) `level-a / level-a` aggregator & `a11y-human-review` Check Run context names; (A11Y-3.2) grace-to-enforce rollout procedure; (A11Y-4.1) waiver approval gate alignment with `Spec ID: OSA`; (A11Y-5.1) criteria block completeness; (A11Y-6.1) HTML semantics enforcement approach; (A11Y-7.1) manual procedure completeness; (A11Y-7.5) `Spec ID: OSA` owner-controlled user-presence key availability — both evidence forms fail closed as `UNVERIFIABLE_APPROVER` until `OSA-8` B1 closure; (A11Y-8.5) GatekeeperQA out of scope confirmed; (A11Y-9.5) diff-hygiene trusted-revision coverage confirmed; (A11Y-10.6) GatekeeperQA out of scope confirmed; (U-1) `job.workflow_sha` reliability confirmed during Phase 1 workflow checks; (U-2) UI-change path filter pattern required before Task 31; (U-3, U-4) `OSA` signing-key readiness tracked before activating owner approvals in Task 32. Task 1 does not block on UNVERIFIED fleet details (U-5 through U-13) resolved during their respective rollout phases.
- Criteria: A11Y-8.1, A11Y-2.5, A11Y-3.1, A11Y-3.2, A11Y-4.1, A11Y-5.1, A11Y-6.1, A11Y-7.1, A11Y-7.5, A11Y-8.5, A11Y-9.5, A11Y-10.6
- Owner: Ky (judgment and merge authority; spec PR submitted by `kiro-agent[bot]` or `@KyPython` per `roles.yml`)
- Gate: No Phase 1 work begins until this task is complete and the spec-only PR is merged to `main`.

**Task 2** — Confirm PR #342 disposition in `KyPython/ai-governance` (adds `edited` trigger). Determine whether it merges before or alongside Phase 1.
- Criteria: A11Y-1.1, A11Y-3.4
- Prerequisite: Task 1

**Task 3** — Confirm disposition of `buildlogic-governance` PR #42 (`execFileSync` diff hygiene + Dependabot scope). Determine what to port versus supersede in Phase 1.
- Criteria: A11Y-9.1, A11Y-8.2
- Prerequisite: Task 1

---

## Phase 1 — Central Workflow and Script Preparation

Tasks 4 through 39 require Task 1 complete. No task in Phase 1 edits any file under `specs/`. Protected governance/CI workflow changes (`Task 5` `self-test.yml`, `Task 37` `governance.yml`, `Task 38` `optin.sh` workflow/protection helpers) additionally require Ky's explicit request per `AGENTS.md` Rule 7.

### Repository Setup

**Task 4** — Confirm `scripts/accessibility/` and `test/accessibility/` are absent or empty in `KyPython/ai-governance` and that no `package.json` exists at repo root. Record current state.
- Criteria: A11Y-8.2 (OD-1)

**Task 5** — Create `scripts/accessibility/` and `test/accessibility/`. Subject to Ky's explicit request (`AGENTS.md` Rule 7), configure `.github/workflows/self-test.yml` (adding Node setup) to run `node --test test/accessibility/`. Confirm no test files are placed under `specs/`.
- Criteria: A11Y-1.9 (governance.yml META_RE/TEST_RE)
- Files touched: `scripts/accessibility/` (new), `test/accessibility/` (new), `.github/workflows/self-test.yml` (modify — Rule 7 Ky authorization required)

### Classify Script

**Task 6** — Implement `.a11y.yml` schema validation and classify script (`scripts/accessibility/classify.js`). Compares `origin/<base_ref>` and head `.a11y.yml` to determine the review path, validates the head declaration, and loads active `.a11y-exempt.yml` waivers exclusively from `origin/<base_ref>` tip — head supplies the validated config and a missing or schema-invalid head produces `undeclared`. Outputs: `undeclared`, `ui:false`, `ui:true`. Applies OD-3 logic including first-declaration path, command-bearing config path, and UI-downgrade detection. Waiver changes and UI downgrades are flagged as requiring full A11Y-7.2 (`Spec ID: OSA`) evidence regardless of whether the rest of the diff is docs or config only. (`governance.yml` exemption enabling the lighter `OD-3` path for new declaration-only `ui:false` PRs is tracked in Task 37.)
- Criteria: A11Y-1.2, A11Y-1.3, A11Y-1.4, A11Y-3.3 (OD-3)
- Files touched: `scripts/accessibility/classify.js` (new)

**Task 7** — Implement URL validation in `scripts/accessibility/url-validate.js`: HTTP-only, localhost/127.0.0.1 only, redirect boundary enforcement, per-URL argument passing.
- Criteria: A11Y-1.5
- Files touched: `scripts/accessibility/url-validate.js` (new)

**Task 8** — Write unit tests for classify and URL validation, covering: `ui:true` schema parsing, `ui:false` + rationale, missing/invalid → `undeclared`, first-declaration path, unapproved UI downgrade rejection, command-bearing config path, non-localhost URL rejection.
- Criteria: A11Y-1.2, A11Y-1.3, A11Y-1.4, A11Y-1.5
- Files touched: `test/accessibility/classify.test.mjs` (new), `test/accessibility/url-validation.test.mjs` (new)

### Dependency and Pin Integrity

**Task 9** — Add `scripts/accessibility/package.json` and frozen lockfile declaring `@axe-core/cli` and `@lhci/cli` at pinned versions, and add an `npm` ecosystem entry targeting `/scripts/accessibility` in `.github/dependabot.yml`. Explicitly enable `label-content-name-mismatch` (`SC 2.5.3`) if `@axe-core/cli` bundles `axe-core < 4.14.0` (or pin `>= 4.14.0`). Document SHA-256 digests for pinned browser and driver binaries. Record versions in evidence.
- Criteria: A11Y-1.7 (OD-1 — no root package.json)
- Files touched: `scripts/accessibility/package.json` (new), `scripts/accessibility/package-lock.json` (new), `.github/dependabot.yml` (modify)

**Task 10** — Implement pin-integrity check in `scripts/accessibility/pin-integrity.js`: reads `job.workflow_repository` and `job.workflow_sha` from the GitHub job context to establish the called workflow's own repository and revision. A caller whose repository SHA differs from the called workflow pin (with empty default `governance-ref: ""`) is expected and correct; that case must succeed. Only a conflicting non-empty secondary `governance-ref` input or a gate script whose bytes do not match the bootstrapped digest must fail. The pinned workflow in Task 29 verifies the script bytes before it invokes this check and supplies the trusted job-context values.
- Criteria: A11Y-1.6
- Files touched: `scripts/accessibility/pin-integrity.js` (new)
- UNVERIFIED: Confirm `job.workflow_sha` is reliably available in the execution context of the reusable workflow (U-1). Per the GitHub contexts reference, `job.workflow_repository` and `job.workflow_sha` are set from the called workflow's location, not `github.sha`. Confirm behavior when the caller's repo SHA differs.

**Task 11** — Write pin-integrity and dep-manifest tests covering all three explicit cases: (1) caller SHA differs from pinned workflow SHA (`governance-ref: ""`) — workflow succeeds and loads scripts at `job.workflow_sha`; (2) non-empty `governance-ref` input conflicts with `job.workflow_sha` — workflow fails; (3) gate script bytes produce wrong digest — workflow fails. Also: frozen lockfile and `/scripts/accessibility` Dependabot entry check.
- Criteria: A11Y-1.6, A11Y-1.7
- Files touched: `test/accessibility/pin-integrity.test.mjs` (new), `test/accessibility/dep-manifest.test.mjs` (new)

### Scan Isolation and Evidence Capture

**Task 12** — Implement isolation model in `capture`: gate scripts checked out to `$RUNNER_TEMP/gate/`; pre-launch host step pre-allocates an ephemeral loopback port in `steps.prep.outputs.port` before PR code runs; PR-controlled `build` and `preview` execute inside an unprivileged non-root container (`--cap-drop=ALL`, `--security-opt=no-new-privileges`, read-only/tmpfs runtime isolation, no mounts to `$RUNNER_TEMP/gate/`, evidence paths, `GITHUB_*` control files, host `/var/run/docker.sock`, or credentials), exposing ONLY `-p 127.0.0.1:<port>:<container-port>`; trusted host process holds exclusive write access to `$RUNNER_TEMP/evidence/`; container is stopped and removed (`docker rm -f`) before computing raw report SHA-256 digests and `manifest-sha256` prior to upload; document shared `ubuntu-latest` host VM limit (`CGW-6.1`-comparable) with untrusted report evaluation split to the downstream `evaluate` job.
- Criteria: A11Y-1.8
- Files touched: `scripts/accessibility/capture.js` (new); job structure implemented in Task 29

**Task 13** — Implement per-URL collision-free evidence directory naming: `$RUNNER_TEMP/evidence/<url-slug>/<run-id>-<attempt>/`. Implement full evidence capture per URL for all fields required by A11Y-10.1.
- Criteria: A11Y-10.1, A11Y-10.4
- Files touched: `scripts/accessibility/capture.js` (modify), `scripts/accessibility/evidence.js` (new)

**Task 14** — Implement failed-stage diagnostics: when build, readiness poll, or scan fails, write available diagnostics to `$RUNNER_TEMP/evidence/stage-errors.log` before the upload attempt. Distinguish tool errors from valid reports containing violations.
- Criteria: A11Y-10.1, A11Y-10.2
- Files touched: `scripts/accessibility/capture.js` (modify)

**Task 15** — Write evidence capture tests: field completeness per URL; upload attempted on scan failure (if: always()); partial diagnostics present on early failure; `if-no-files-found: error` set.
- Criteria: A11Y-10.1, A11Y-10.2
- Files touched: `test/accessibility/evidence.test.mjs` (new)

**Task 16** — Write isolation tests: preview process cannot read `$RUNNER_TEMP/gate/` or write to evidence paths; no credential leakage from preview step.
- Criteria: A11Y-1.8
- Files touched: `test/accessibility/isolation.test.mjs` (new)

### Trusted Evaluator

**Task 17** — Implement the trusted evaluator (`scripts/accessibility/evaluator.js`) running in a separate `evaluate` job (`contents: read`). Evaluator downloads the artifact via `actions/download-artifact` using the immutable `artifact-id` output from `capture`, verifies `manifest.json` against `manifest-sha256` plus expected run ID, attempt number, and head SHA before reading any report, and verifies each per-URL report SHA-256 digest against `manifest.json` before parsing it. Treats wrong artifact identity, digest mismatch, missing upload output, or failed upload as a corrupt-evidence failure that blocks the result.
- Criteria: A11Y-10.3
- Files touched: `scripts/accessibility/evaluator.js` (new)

**Task 18** — Implement §2 threshold enforcement in the evaluator: zero critical/serious axe violations across all WCAG 2.2 Level A rules (`1.4.1`, `1.4.2`, `2.2.1`, `2.2.2`, and `2.5.3` `label-content-name-mismatch`, post-waiver); Lighthouse >= 0.95 per URL independently of waivers; moderate/minor reporting.
- Criteria: A11Y-2.2, A11Y-2.3, A11Y-2.1
- Files touched: `scripts/accessibility/evaluator.js` (modify)

**Task 19** — Implement fail-closed evaluator conditions: HTTP >= 400, empty rendered application, missing/corrupt per-URL evidence, unexpected scanner failure, Lighthouse `runtimeError`, missing/null/invalid category score, failed upload, failed governance checkout, digest mismatch. Failed capture or upload leaves result failing even when evaluation is skipped (enforced by final `level-a` aggregator job).
- Criteria: A11Y-10.3
- Files touched: `scripts/accessibility/evaluator.js` (modify)

**Task 20** — Write evaluator tests: fail-closed for each listed condition including wrong artifact identity, `manifest-sha256`/report digest mismatch, missing `artifact-id` output, and failed upload; ordinary first PR passes against absolute thresholds without prior baseline; moderate/minor findings reported but do not block; Lighthouse 0.95 evaluated per URL independent of axe waivers; failed upload leaves result failing with diagnostics preserved.
- Criteria: A11Y-2.2, A11Y-2.3, A11Y-10.3, A11Y-10.4
- Files touched: `test/accessibility/evaluator.test.mjs` (new)

### Waiver Logic

**Task 21** — Implement §4 waiver logic (`scripts/accessibility/waivers.js`): reads `.a11y-exempt.yml` from `origin/<base_ref>` tip only (resolved cleanly on `edited` events); normalizes dynamic container loopback ports back to declared canonical origins before matching repository + exact normalized URL + axe rule ID + reason + approver + creation date + ISO expiry; rejects blanket scopes, malformed entries, and expired waivers; records each applied waiver and remaining blocking findings. Evaluates Lighthouse 0.95 independently on every URL.
- Criteria: A11Y-4.1, A11Y-4.2, A11Y-4.3, A11Y-4.4
- Files touched: `scripts/accessibility/waivers.js` (new)

**Task 22** — Write waiver tests: base-branch-tip-only read (including base revocation visible on `edited`); dynamic port normalization matching exact normalized URLs; waiver introduced by this PR is not effective; blanket/malformed/expired entries rejected; waiver applies only to matching axe rule+URL; Lighthouse evaluated independently of waiver.
- Criteria: A11Y-4.2, A11Y-4.3, A11Y-4.4
- Files touched: `test/accessibility/waivers.test.mjs` (new)

### Determinism

**Task 23** — Implement determinism requirement: no silent retry-to-green; committed rule/timing pins per URL loaded from the pinned revision.
- Criteria: A11Y-2.4
- Files touched: `scripts/accessibility/capture.js` (modify), `.github/workflows/accessibility.reusable.yml` (modify — in Task 29)

**Task 24** — Write determinism tests: identical input produces identical pass/fail; no retry path exists that can change outcome without a new commit.
- Criteria: A11Y-2.4
- Files touched: `test/accessibility/determinism.test.mjs` (new)

### Remediation Comparison

**Task 25** — Implement optional remediation comparison behavior in `scripts/accessibility/remediation.js`: stores `baseline/<url-slug>/` and `retest/<url-slug>/` separately; requires matching normalized page URL, readiness condition, viewport/emulation, and starting state before comparing; reports a mismatch as an invalid comparison; a favorable delta never overrides a failing absolute score.
- Criteria: A11Y-10.5
- Files touched: `scripts/accessibility/remediation.js` (new)

**Task 26** — Write remediation comparison tests: baseline/retest kept separate; mismatched metadata reported as invalid; favorable delta does not override failing absolute score.
- Criteria: A11Y-10.5
- Files touched: `test/accessibility/remediation.test.mjs` (new)

### Summary and Permissions

**Task 27** — Implement `scripts/accessibility/summary.js` enforcing the fixed summary order: verdict and completeness, per-URL axe/Lighthouse results, stage errors, active exemptions, artifact reference. Marks inapplicable sections for no-UI and diff-hygiene runs. Escapes untrusted text in annotations and summaries. Emits `::warning::` annotations for moderate/minor findings and pending §7 manual verification.
- Criteria: A11Y-1.9, A11Y-1.10
- Files touched: `scripts/accessibility/summary.js` (new)

**Task 28** — Write summary and permissions tests: section ordering; inapplicable markers present for no-UI runs; untrusted text escaped; `contents: read` enforced (no `contents: write` or `pull-requests: write` in scanning jobs).
- Criteria: A11Y-1.9, A11Y-1.10
- Files touched: `test/accessibility/summary-order.test.mjs` (new), `test/accessibility/permissions.test.mjs` (new)

### Reusable Workflows

**Task 29** — Author `.github/workflows/accessibility.reusable.yml` with `workflow_call` interface, `contents: read`, optional `governance-ref` defaulting to `""`, `classify` job, `capture` job (containerized `build`+`preview` + host scans + `upload-artifact` `if: always()`/`if-no-files-found: error` exporting `artifact-id`, `artifact-name`, `manifest-sha256`, `run-id`, `run-attempt`), separate `evaluate` job (`actions/download-artifact`), and final `if: always()` `level-a` aggregator job (`needs: [classify, capture, evaluate]`) writing the unified `A11Y-1.10` summary and preserving required check `level-a / level-a` across all modes (`undeclared`, `ui:false`, `ui:true`). Implement SHA-256 script verification bootstrap before invoking scripts from Tasks 6–28 (including Task 10 pin-integrity). Pin all third-party actions to full commit SHAs.
- Criteria: A11Y-1.1, A11Y-1.2, A11Y-1.3, A11Y-1.4, A11Y-1.6, A11Y-1.8, A11Y-1.9, A11Y-3.1, A11Y-10.2
- Files touched: `.github/workflows/accessibility.reusable.yml` (new)

**Task 30** — Write workflow-caller integration test: verifies `workflow_call` interface shape, empty `governance-ref: ""` default, `job.workflow_sha` usage (not `github.sha`), and presence of the final `if: always()` `level-a` aggregator job preserving `level-a / level-a` on skipped `ui:false` and failed `undeclared` runs.
- Criteria: A11Y-1.1, A11Y-1.6, A11Y-3.1
- Files touched: `test/accessibility/workflow-caller.test.mjs` (new)

### Human-Verification Check

**Task 31** — Implement UI-change path filter (`scripts/accessibility/ui-change-filter.js`). Filter pattern to be confirmed by Ky before this task executes — UNVERIFIED (U-2).
- Criteria: A11Y-7.3, A11Y-7.4
- Files touched: `scripts/accessibility/ui-change-filter.js` (new)
- Prerequisite: Ky confirms filter pattern (Task 1 follow-on)

**Task 32** — Implement §7 manual-check Check Run reporter workflow (`.github/workflows/a11y-human-review.yml`) and logic (`scripts/accessibility/manual-check.js`) executing zero PR code (`permissions: contents: read, checks: write, pull-requests: read`, plus `actions: read` if reading `workflow_run` metadata). Triggered on base branch by `workflow_run` (`Accessibility` `completed` — fork-safe) and `pull_request_review` (`submitted`, `dismissed`, `edited`). Creates/updates GitHub Actions Check Run `a11y-human-review` on exact `head_sha` as blocking (`in_progress` or `action_required`) for UI-changing PRs, governed waiver changes, and UI downgrades, independently re-fetching head SHA and evidence without caching. Verifies `Spec ID: OSA` (`ssh-keygen -Y verify` in namespace `ai-governance-a11y-review@v1` against pinned `allowed_signers` + revocation list on `KyPython/ai-governance` `main`, or Candidate B `ed25519_verify`) over pre-submission canonical JSON (`repository`, `pr`, `head_sha`, `decision`, `checks`, `issued_at`, `expires_at`, `nonce` — no post-submit `review.id`) for form (a) current `@KyPython` approving review or form (b) out-of-band signed artifact. Fails closed as `UNVERIFIABLE_APPROVER` / `UNVERIFIED` until `OSA` B1 key enrollment and demonstration complete (`OSA-8.5`; no owner key is generated or enrolled here). Resolves `success` (N/A) only when no waiver change or UI downgrade applies AND either `ui: false` (with zero front-end filter matches) or non-UI diff only. Rejects PR-body YAML, checkboxes, plain-file approvers, username-only approvals, typed OTPs, CODEOWNERS entries, expired/revoked/replayed records, and unverified shared-credential submissions.
- Criteria: A11Y-3.3, A11Y-4.1, A11Y-7.2, A11Y-7.3, A11Y-7.4, A11Y-7.5
- Files touched: `.github/workflows/a11y-human-review.yml` (new), `scripts/accessibility/manual-check.js` (new)
- Note: Implementing the fail-closed reporter/verifier does NOT enroll a signing key or exit `UNVERIFIABLE_APPROVER`; key enrollment and B1 closure remain deferred to `Spec ID: OSA`.

**Task 33** — Write manual-check tests: (1) blocking → `success` on current `@KyPython` approving review carrying verified `OSA` test-key signature (`OSA-6.4` throwaway test key) at current `head_sha` without post-submit `review.id`; (2) `success` → blocking on review dismissal, expiry, revocation, or replay at same `head_sha`; (3) `success` → blocking on new commit; (4) rejection of stale review predating `head_sha`; (5) rejection of PR-body YAML or checkboxes; (6) `UNVERIFIABLE_APPROVER` hold when no key pinned on `main` or username-only approval; (7) N/A `success` for both docs/CI-only AND `ui: false` non-UI code PRs when no waiver/downgrade applies; (8) blocking when waiver change or UI downgrade applies; (9) independent stateless fetch per reevaluation event.
- Criteria: A11Y-3.3, A11Y-4.1, A11Y-7.2, A11Y-7.3, A11Y-7.4, A11Y-7.5
- Files touched: `test/accessibility/manual-check.test.mjs` (new)

### Diff-Hygiene & Governance Integration

**Task 34** — Author `.github/workflows/diff-hygiene.reusable.yml` (migrating/updating from `buildlogic-governance` per Task 3 disposition). Implement canonical manifest source (`## Files touched` PR body; `--manifest-file` for `dependabot[bot]` dependency/workflow-only PRs), remove `.pr-scope` root-file precedence globally, use fail-closed `git merge-base` over fetched `origin/<base_ref>` and `head_sha` (removing `HEAD~1 HEAD` and silent `git()` fallbacks), and load scripts via `job.workflow_sha` with empty default `governance-ref: ""`.
- Criteria: A11Y-9.1, A11Y-9.5
- Files touched: `.github/workflows/diff-hygiene.reusable.yml` (new or migrate)

**Task 35** — Implement deterministic guards in `scripts/accessibility/diff-hygiene.js` & entrypoint `scripts/accessibility/run-diff-hygiene.js`, resolving all observed legacy script bugs: (1) fix `## Files touched` regex to stop cleanly at `\n##` OR `\n###` subheadings; (2) replace line-based `inDeps` `package.json` scanner with `JSON.parse` diffing of `dependencies` between base and head, and replace `includes()` substring checks with exact package-name matching; (3) block stray files (`*.log`, `*.tmp`, `debug*`, `scratch*`, `.sw[op]`, `.DS_Store`, `node_modules/`); (4) block out-of-manifest files; remove hardcoded `lintPassed: true` and shared fallback linter/formatter; emit > 400 lines/file and > 30 files advisories.
- Criteria: A11Y-9.1, A11Y-9.2, A11Y-9.3, A11Y-9.4, A11Y-6.2
- Files touched: `scripts/accessibility/diff-hygiene.js` (new), `scripts/accessibility/run-diff-hygiene.js` (new)

**Task 36** — Write diff-hygiene tests: `## Files touched` ending at `###` subheadings; `dependabot[bot]` fallback; structural `package.json` runtime-dep detection (ignoring `devDependencies`/`engines`/`exports` keys added after `"dependencies"`); exact dependency name matching (`app` vs `src/app.js`); three blocking checks; no hardcoded lint; per-repo lint reported only when run; > 400 lines warning; > 30 files warning; fail-closed `merge-base` check.
- Criteria: A11Y-9.1, A11Y-9.2, A11Y-9.3, A11Y-9.4, A11Y-6.2
- Files touched: `test/accessibility/diff-hygiene.test.mjs` (new)

**Task 37** — Subject to Ky's explicit request (`AGENTS.md` Rule 7), update `.github/workflows/governance.yml` (`CONFIG_RE` / conditional policy) to support `OD-3`'s lighter review path strictly for first, schema-valid, command-free `ui: false` `.a11y.yml` declarations (keeping ordinary code/spec gates active for command-bearing configs, UI downgrades, mixed PRs, and `.a11y-exempt.yml`).
- Criteria: A11Y-1.3, A11Y-1.4 (OD-3)
- Files touched: `.github/workflows/governance.yml` (modify — Rule 7 Ky authorization required)

**Task 38** — Update `scripts/optin.sh` and `scripts/sweep.py` so automated opt-in and pin-bump PR bodies include valid `## Files touched` sections (passing `diff-hygiene / hygiene`), and update `optin.sh --protect` (`APP=15368`) to preserve configured `a11y-human-review` required Check Runs even though triggered by `workflow_run` / `pull_request_review`. (Changes affecting workflows/protection behavior require Ky's review/merge.)
- Criteria: A11Y-3.1, A11Y-9.1, A11Y-8.2
- Files touched: `scripts/optin.sh` (modify), `scripts/sweep.py` (modify)

### Self-Test Integration

**Task 39** — Verify `.github/workflows/self-test.yml` runs `node --test test/accessibility/` alongside `tests/` Python suites and all Phase 1 tests pass locally and in CI. Record result before proceeding to Phase 2.
- Criteria: A11Y-8.2 (OD-1)

---

## Phase 2 — Migrate Callers and Begin Onboarding

Tasks 40–45 require Phase 1 complete (Task 39 passed) and separate implementation authorization.

**Task 40** — Update `KyPython/ai-governance` caller (`.github/workflows/accessibility.yml`) to pin the tested central SHA from Phase 1. Verify green PR checks.
- Criteria: A11Y-3.4, A11Y-8.3
- UNVERIFIED: Central SHA not yet established (Phase 1 output — U-13).

**Task 41** — Update `KyPython/visit-taniti` caller: pin to central SHA, add `edited` trigger. Verify green PR checks in grace mode before enabling required status checks. This is a local owner dependency on the `visit-taniti` repository; home-repo code does not edit it directly.
- Criteria: A11Y-3.2, A11Y-3.4, A11Y-8.3

**Task 42** — Verify `visit-taniti` check context (`level-a / level-a`) is registered from green `pull_request` runs. Confirm the check context before proposing required-check enablement for that repo. Never add to org-wide baseline rulesets.
- Criteria: A11Y-3.1, A11Y-3.2

**Task 43** — Classify `KyLamportLogic/ky-cloud-control-plane` UI status (UNVERIFIED); author `.a11y.yml` and thin caller; verify access under repository visibility rules. Record any access blocker. This is a local owner dependency on that repository.
- Criteria: A11Y-8.3, OD-4
- UNVERIFIED: UI status and access eligibility (U-5).

**Task 44** — Classify `KyLamportLogic/LamportLogic`, `KyPython/site-forecast-app`, `KyPython/claim-checker`, and `AAH20/aegis-effectproof` by current UI status and access evidence. Record results. Plan per-repo §5 specs for any UI-source fixes required (those specs originate in each target repo, not in `ai-governance`). Record `AAH20/aegis-effectproof` owner access and eligibility as UNVERIFIED.
- Criteria: A11Y-8.3, OD-4
- UNVERIFIED: UI status for all four; `AAH20/aegis-effectproof` access (U-6 through U-9).

**Task 45** — For each Phase 2 repo moving to enforcement: verify exact check context from green PR runs, then enable required status checks in per-repo ruleset or verified branch protection only (using updated `optin.sh --protect` from Task 38 where applicable). Never add un-reported checks to org-wide baseline rulesets.
- Criteria: A11Y-3.1, A11Y-3.2

---

## Phase 3 — Complete Fleet Coverage

Tasks 46–50 require Phase 2 complete and separate authorization per repo.

**Task 46** — Reconcile remaining active repos (`KyPython/repair-bench`, `pr-night-watchman`, `odin-tasks`, `physical-engineering`, `repo-starter`, `KyPython/KyPython`, `KyLamportLogic/scribe-note-audit`, `adaption-authz-simulator`) against OD-4. Classify each by UI status. Record blockers. Each is a local owner dependency.
- Criteria: A11Y-8.4, OD-4
- UNVERIFIED: UI status and access for all named repos (U-10, U-11).

**Task 47** — Plan `.a11y.yml` and caller scaffolding into `ky-new-repo` and `sweep.py` rollout paths.
- Criteria: A11Y-8.4

**Task 48** — Confirm fork/archive exclusion list by enumerating all owned repositories and inspecting each repository’s fork and archive fields per OD-4.
- Criteria: A11Y-8.4, OD-4
- UNVERIFIED: Confirm fork/archive status per repo (U-12).

**Task 49** — After confirming all active callers have migrated to central workflows: open deprecation PRs for legacy `KyLamportLogic/buildlogic-governance` workflows and scripts/tests. These PRs originate in `buildlogic-governance` through its authorized spec-author process, not in `ai-governance`.
- Criteria: A11Y-8.4
- Prerequisite: All active callers confirmed migrated (Tasks 40–46 complete).

**Task 50** — Verify actual check contexts before enabling required checks for each Phase 3 repo. Record final fleet state against OD-4.
- Criteria: A11Y-3.1, A11Y-3.2, A11Y-8.4

---

## Non-Goals (Explicit Dispositions)

| Criterion | Disposition |
|---|---|
| A11Y-2.1 | Covered collectively by A11Y-2.2 through A11Y-2.5; no separate task |
| A11Y-2.5 | Manual review by Ky of coverage table in design.md; no coding task |
| A11Y-3.1 | Verified via aggregator Check context + `test/accessibility/workflow-caller.test.mjs` (Tasks 29, 30, 38) |
| A11Y-3.2 | Docs / manual rollout runbook; no separate coding task |
| A11Y-3.4 | Tracked via Tasks 40–41 |
| A11Y-4.1 | Signature verification wired via Task 32 Check Run reporter; acceptance of signed waiver approvals remains blocked (`UNVERIFIABLE_APPROVER`) until `Spec ID: OSA` B1 key enrollment; no CODEOWNERS-only path |
| A11Y-5.1 | Criteria block is present in design.md; no separate coding task |
| A11Y-6.1 | Enforced via manual PR review; no automated gate task |
| A11Y-6.2 | Covered by diff-hygiene (Tasks 34–36) and PR review |
| A11Y-7.1 | Manual review of procedures in design.md by Ky; no coding task |
| A11Y-7.5 | Blocked at `UNVERIFIABLE_APPROVER` (`Spec ID: OSA`); Task 32 builds fail-closed check reporter only — NO task generates, stores, or enrolls an owner signing key until `OSA-8` B1 demonstration |
| A11Y-8.1 | Phase 0 gate (Task 1); no coding task |
| A11Y-8.5 | Out of scope; no task |
| A11Y-9.5 | Covered by A11Y-1.6, A11Y-1.9, A11Y-1.10 applied to diff-hygiene workflow (Task 34); no separate task |
| A11Y-10.6 | Out of scope; no task |

---

## UNVERIFIED Items Summary

| ID | Item | Evidence needed to resolve |
|---|---|---|
| U-1 | `job.workflow_sha` context availability | Confirm the context is reliably set in the called workflow's execution environment and reflects the called workflow's pinned revision, not the caller's `github.sha`; a differing caller SHA must not cause failure |
| U-2 | UI-change path filter pattern | Ky confirmation of exact filter before Task 31 |
| U-3 | `Spec ID: OSA` signing channel / form (a) key readiness | Ky completes `OSA` T1 device/app check (`ssh-keygen -Y sign` in namespace `ai-governance-a11y-review@v1` or Candidate B `ed25519_verify`), enrolls public `allowed_signers` on `KyPython/ai-governance` `main`, and closes `OSA-8` B1; Check Run holds at `UNVERIFIABLE_APPROVER` until verified |
| U-4 | Form (b) verifiable artifact mechanism | Same `OSA` pinned key on `KyPython/ai-governance` `main`; out-of-band signed canonical record referenced outside PR head; `$0` cost, no new paid/hosted service; stays `UNVERIFIABLE_APPROVER` until `OSA-8` closes |
| U-5 | `ky-cloud-control-plane` UI status | `gh repo view` + inspect for web-serving files |
| U-6 | `LamportLogic` UI status | `gh repo view` + confirm Claim Checker web UI presence |
| U-7 | `site-forecast-app` UI status | `gh repo view` + inspect |
| U-8 | `claim-checker` UI status | `gh repo view` + inspect |
| U-9 | `AAH20/aegis-effectproof` owner access and eligibility | Confirm Ky has workflow-install access; verify no policy blocker |
| U-10 | Remaining KyPython repos UI status | `gh repo list KyPython --no-archived` + per-repo inspection (incl. `KyPython/KyPython`) |
| U-11 | Remaining KyLamportLogic repos UI status | `gh repo list KyLamportLogic --no-archived` + per-repo inspection |
| U-12 | Fork/archive exclusion list accuracy | Enumerate the full owner inventory, then classify by `isFork` and `isArchived` per OD-4 |
| U-13 | Central workflow SHA for Phase 2 caller pins | Output of Phase 1 merge (Task 40) |
