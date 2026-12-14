# Accessibility & Diff-Hygiene Enforcement

**Spec ID: A11Y**
**Location:** `specs/accessibility-enforcement/`
**Status:** Post-audit reconciled review draft for Ky (2026-12-14). Prior Kiro text/amendments reconciled on 2026-12-13; audit blockers P0–P2 resolved below pending Ky sign-off and authorized spec PR.
**Source:** December 7 checklist, reconstructed brief, Ky decisions OD-1 through OD-4 (incorporated 2026-12-11), December 13 Kiro/Codex reconciliation, and December 14 technical/security audit findings.

---

## Purpose

Enforce deterministic, machine-verifiable accessibility and diff-hygiene gates on every qualifying PR across the KyPython and KyLamportLogic fleets, while retaining human judgment for the subset of WCAG criteria that automation cannot reliably verify.

---

## Owner Decisions (OD-1 – OD-4)

**OD-1. Canonical home.** Migrate the accessibility and diff-hygiene reusable workflows and this spec to `KyPython/ai-governance`. Run Node gate tests through `.github/workflows/self-test.yml`. Keep the root free of a new `package.json`. The October 14 Level AA draft is historical.

**OD-2. Severity thresholds.** After applying the narrow axe waivers in §4, any critical or serious finding blocks. Report moderate and minor findings by rule ID and URL. Every scanned URL must independently score at least 0.95 in Lighthouse accessibility.

**OD-3. Config-review path.** The gate compares the proposed `.a11y.yml` at head with the trusted base branch tip (`origin/<base_ref>`) to determine the review path and validate the new declaration. The head version supplies the validated config; a missing or schema-invalid head fails closed. Only a first, schema-valid, declaration-only `.a11y.yml` qualifies for the lighter review path (enabling that exemption in `KyPython/ai-governance` requires an explicit, Ky-authorized update to `CONFIG_RE` / conditional path exemption in `.github/workflows/governance.yml`, because `.a11y.yml` is currently treated as code). A new `ui: false` declaration with a rationale requires an owner review notice and may proceed without a separate spec or tests for that file once the `governance.yml` exemption is authorized. Mixed PRs retain ordinary review for all other changes. Config additions or edits supplying build or preview commands take the ordinary code-review path. Other edits to an existing declaration follow ordinary review. Changing a base-branch `ui: true` declaration to `ui: false` requires Ky's explicit authenticated approval subject to the same human-proof requirement as §7 (A11Y-7.2 / Spec ID `OSA`). Missing or schema-invalid head config fails closed regardless of whether the diff would otherwise be docs or config only. Review waiver changes separately under §4; waiver approvals require the same evidence verification as a UI-changing PR review.

**OD-4. Fleet scope.** Include all active, non-fork, non-archived repositories owned by `KyPython` or `KyLamportLogic`, plus explicitly named external targets such as `AAH20/aegis-effectproof`. Determine UI status per repo. Verify owner access and caller eligibility before scheduling an external rollout. The December 7 inventory (see design.md §Rollout) seeds planning only; recheck before execution.

---

## Acceptance Criteria

Every `SHALL` appears on the same line as its criterion ID. Criteria are numbered `A11Y-<section>.<index>`.

### §1 — Reusable Accessibility Gate Architecture

**A11Y-1.1** The system SHALL expose one shared `workflow_call` reusable workflow (`accessibility.reusable.yml`) consumed by per-repo thin caller workflows triggering on `pull_request` events `[opened, synchronize, reopened, edited]` targeting `main`.

**A11Y-1.2** The gate SHALL support `ui: true` mode: resolve declared `build`, `preview`, `urls[]` (non-empty), optional `wait_on` with a readiness timeout, `viewport` (default 1280 × 720), and `starting_state`; build the preview; poll for readiness to a hard timeout; retain diagnostics on failure; and scan every declared URL with both axe and Lighthouse.

**A11Y-1.3** The gate SHALL support `ui: false` with a non-empty `rationale` as a valid no-UI pass, emitting a non-blocking drift warning if web-serving files are added in that PR.

**A11Y-1.4** The gate SHALL fail closed with a distinct `undeclared` result (not `exempt`) when `.a11y.yml` is missing or schema-invalid.

**A11Y-1.5** The gate SHALL parse `urls[]` and `wait_on` as URLs, permit only HTTP on the approved local preview origin (`localhost` or `127.0.0.1`), enforce that boundary on redirects, and pass each URL as its own argument.

**A11Y-1.6** Every third-party action SHALL be pinned to a full commit SHA. Trusted gate scripts SHALL be loaded from the same repository and immutable revision as the caller-pinned reusable workflow, identified using `job.workflow_repository` and `job.workflow_sha` from the GitHub job context. The bootstrap step SHALL independently verify absolute gate script bytes against pinned SHA-256 hashes stored in the reusable workflow before invoking any script; scripts cannot verify themselves before executing. The optional `governance-ref` input SHALL default to an empty string (`""`) so callers omitting it resolve exclusively via `job.workflow_sha`. A caller whose own SHA differs from the called workflow's pin SHALL succeed and load the called workflow's repository at `job.workflow_sha`; only a non-empty conflicting secondary `governance-ref` input or a gate script whose bytes do not match the pinned digest SHALL cause failure. The design SHALL include explicit test cases for: a caller SHA differing from the workflow pin (must succeed), a mismatched non-empty `governance-ref` (must fail), and a gate script with a wrong digest (must fail).

**A11Y-1.7** `@axe-core/cli` and `@lhci/cli` SHALL be installed from a committed dependency manifest with a frozen lockfile under `scripts/accessibility/`, monitored by `.github/dependabot.yml` (`npm` ecosystem for `/scripts/accessibility`). Browser and driver versions SHALL be pinned and their binaries verified against trusted SHA-256 digests before scanning. Used versions SHALL be recorded in evidence. If `@axe-core/cli` bundles an `axe-core` release prior to `4.14.0` where `label-content-name-mismatch` (SC 2.5.3) is experimental, the scanner invocation SHALL explicitly enable it (or pin a release bundling `>= 4.14.0`).

**A11Y-1.8** PR-controlled build and preview commands SHALL run inside an unprivileged non-root container on the capture job's runner (`--cap-drop=ALL`, `--security-opt=no-new-privileges`, read-only/tmpfs-isolated runtime paths) with no mounts to `$RUNNER_TEMP/gate/`, captured evidence paths, runner control files (`GITHUB_*`), host `/var/run/docker.sock`, or credentials, exposing ONLY a pre-allocated host loopback port (`127.0.0.1:<port>`) passed via step output before container launch. The trusted host scanner process SHALL reach the preview only via that loopback port, capture raw reports outside the workspace, stop and remove the preview container before hashing reports, and record SHA-256 digests of `manifest.json` and raw reports before upload. Because steps in a GitHub-hosted `ubuntu-latest` runner share the host VM boundary (comparable to `CGW-6.1`), containerization prevents accidental or script-level tampering without claiming hardware VM isolation; untrusted evidence evaluation SHALL therefore run in a separate downstream job (`evaluate`) over digest-verified artifacts.

**A11Y-1.9** Both shared workflows (`accessibility.reusable.yml` and `diff-hygiene.reusable.yml`) SHALL use `contents: read` throughout all classification, capture, evaluation, aggregation, and diff-hygiene jobs (downloading in-run artifacts via `actions/download-artifact` and immutable `artifact-id` without requiring `actions: read`). Results SHALL be reported through `$GITHUB_STEP_SUMMARY` and `::warning::` annotations. The separate privileged §7 Check Run reporter workflow (`.github/workflows/a11y-human-review.yml`) SHALL execute zero PR code and SHALL hold only minimum permissions (`contents: read`, `checks: write`, `pull-requests: read`, plus `actions: read` if reading triggering `workflow_run` metadata). PR metadata SHALL be passed via `env:` and untrusted text SHALL be escaped in annotations and summaries.

**A11Y-1.10** Both shared workflows SHALL produce summaries in this order: verdict and completeness, per-URL axe and Lighthouse results, stage errors, active exemptions, artifact reference. Inside multi-job `accessibility.reusable.yml`, the final `level-a` aggregator job SHALL emit this complete ordered `$GITHUB_STEP_SUMMARY` from upstream job outputs/diagnostics. Inapplicable sections SHALL be explicitly marked for no-UI runs and diff-hygiene runs. Advisories and pending manual verification SHALL be annotated.

### §2 — Thresholds & WCAG 2.2 Level A Coverage

**A11Y-2.1** The gate SHALL target WCAG 2.2 Level A as the minimum on every PR. This criterion is satisfied by A11Y-2.2 through A11Y-2.5 collectively.

**A11Y-2.2** After §4 filtering, the gate SHALL require zero critical and zero serious axe violations across all tested URLs, running all applicable WCAG Level A axe rules through 2.2 (including rules introduced in WCAG 2.1, `1.4.1`, `1.4.2`, `2.2.1`, `2.2.2`, and explicitly enabling `label-content-name-mismatch` for SC 2.5.3 when using `axe-core` below `4.14.0`). Moderate and minor findings SHALL be reported by rule ID and URL.

**A11Y-2.3** The gate SHALL require a valid Lighthouse accessibility score >= 0.95 on every scanned URL individually. The measured score SHALL be reported even when an axe finding on that URL has a waiver.

**A11Y-2.4** The gate SHALL be deterministic: identical commit plus identical rendered output SHALL produce identical pass/fail. Flakiness mitigation SHALL use committed, reviewed rule/timing pins per URL rather than silent retry-to-green.

**A11Y-2.5** `design.md` SHALL document a complete WCAG 2.2 Level A coverage table of 31 distinct applicable criteria, classifying each as `automated`, `partial`, or `manual-only` against the pinned `@axe-core/cli` ruleset (`1.4.1`, `1.4.2`, `2.2.1`, and `2.2.2` partial; `3.3.1` manual-only), with an actionable manual check and direct numbered §7 procedural reference for every `partial` and `manual-only` row. The table SHALL explicitly include SC 1.2.2, 1.2.3, 2.1.4, 2.4.2 (partial), 2.5.2, 2.5.3 (partial), 3.1.1 (partial), 3.2.1, 3.2.2, and 4.1.2 (partial). All `partial` and `manual-only` criteria SHALL route to §7.

### §3 — Merge Enforcement, Check Contexts & Rollout

**A11Y-3.1** Required-status-check configuration SHALL reference GitHub's actual `<caller-job> / <reusable-job>` check contexts (`level-a / level-a`, `diff-hygiene / hygiene`) plus the `a11y-human-review` GitHub Actions Check Run (never synthetic names such as `accessibility/level-a` or legacy Commit Statuses dropped by `optin.sh --protect` and blocked on fork PRs). `accessibility.reusable.yml` SHALL end with an `if: always()` aggregator job named `level-a` (`needs: [classify, capture, evaluate]`) so `level-a / level-a` is always emitted including on `ui: false` and `undeclared` runs, and `optin.sh --protect` SHALL preserve configured `a11y-human-review` checks alongside `pull_request` jobs.

**A11Y-3.2** Rollout SHALL proceed in two phases: (1) grace mode — merge caller and `.a11y.yml` with the workflow running `pull_request`-only against `main`, never `push: main`, until `main` is remediated and GitHub has registered the exact check context from green runs; (2) enforce mode — enable required status checks after the check context is confirmed. Required checks SHALL be added only to per-repo rulesets or verified branch protection, never to org-wide baseline rulesets where missing callers would freeze merges across repositories.

**A11Y-3.3** The design SHALL specify `.github/workflows/a11y-human-review.yml` (executing zero PR code) to register and reevaluate the `a11y-human-review` GitHub Actions Check Run via `workflow_run` (`Accessibility` `completed` for fork-PR support) and `pull_request_review` (`submitted`, `dismissed`, `edited`) at the exact PR head SHA without requiring a new commit, while preserving all existing unrelated required checks.

**A11Y-3.4** Existing accessibility callers SHALL be updated as part of the phased migration (§8).

### §4 — Scoped, Time-Boxed Exemptions

**A11Y-4.1** Every change to `.a11y-exempt.yml` SHALL require authenticated approval from Ky, subject to the same human-authentication requirement as §7 (A11Y-7.2, A11Y-7.3, and A11Y-7.5 / `Spec ID: OSA`).

**A11Y-4.2** For each PR, active waivers SHALL be read exclusively from the current trusted base branch tip (`origin/<base_ref>`, resolved without trusting PR head or sticky stale `pull_request.base.sha` on `edited` events). A waiver introduced or broadened by a PR becomes eligible for subsequent PRs only after it lands on that base branch.

**A11Y-4.3** Each waiver entry SHALL specify repository, exact normalized target URL, exact axe rule ID, reason, human approver, creation date, and ISO expiry. Dynamic ephemeral container loopback ports SHALL be normalized back to the declared canonical origin/path, query, and client route before URL matching. Blanket scopes, malformed entries, and expired waivers SHALL be rejected.

**A11Y-4.4** The gate SHALL record raw findings, each applied waiver, and remaining blocking findings. A waiver SHALL affect only the matching axe finding. The raw Lighthouse score SHALL be evaluated against 0.95 on every URL even when an axe waiver applies.

### §5 — Spec-First Integration

**A11Y-5.1** `design.md` SHALL include a reusable "Accessibility Acceptance Criteria" markdown block suitable for pasting into any future UI spec before implementation, covering: automated thresholds (§2), explicit URL/page list, keyboard reachability (Tab / Shift-Tab / Enter / Space / Escape + visible focus), labeled controls, `<html lang>` + text alternatives, and recorded manual checklist (§7).

### §6 — Implementing-Agent Instructions & Minimal-Diff Discipline

**A11Y-6.1** UI implementations SHALL use native semantic HTML (`<button>`, `<a href>`, `<nav>`, `<main>`, ordered headings; no clickable `<div>` or `<span>`), explicit input labeling, ARIA only when native semantics are insufficient, focus visibility with modal/menu trap and focus restoration, `<html lang>`, and meaningful text alternatives.

**A11Y-6.2** Every implementation PR SHALL declare the exact files-touched manifest before editing, touch only listed files, map every hunk to an approved spec criterion, and include zero unrequested abstractions, dependencies, refactors, or stray files (`*.log`, `*.tmp`, `debug*`, `scratch*`, editor swaps, `node_modules/`). A PR that adds unrequested scope SHALL fail review even if all tests pass.

### §7 — Manual Verification & Human Skill Retention Gate

**A11Y-7.1** The spec SHALL define repeatable keyboard-only pass, NVDA/VoiceOver spot-check, and Visual/Media/Timing/Cognitive spot-check procedures covering every `partial` and `manual-only` WCAG 2.2 Level A criterion (including 1.2.1–1.2.3, 1.4.1, 1.4.2, 2.1.4, 2.2.1, 2.2.2, 2.3.1, 2.4.1, 2.4.2, 2.4.3, 2.4.4, 2.5.1–2.5.4, 3.1.1, 3.2.1, 3.2.2, 3.2.6, 3.3.1, 3.3.2, 3.3.7, and 4.1.2), each with a direct numbered procedure step and an explicit N/A path when absent from PR scope.

**A11Y-7.2** For UI-changing PRs, merge SHALL be blocked until Ky supplies owner-controlled cryptographic proof unavailable to agents, aligned with `KyPython/ai-governance/specs/owner-signed-stage-approval` (`Spec ID: OSA`: OpenSSH `ssh-keygen -Y sign`/`verify` in dedicated namespace `ai-governance-a11y-review@v1` per `OSA-2.5` against an `allowed_signers` public key and revocation list pinned on `KyPython/ai-governance` `main`, or Candidate B Ed25519 fallback per `OSA-9.3`), verified over a canonical JSON decision record containing `purpose` (`a11y-human-review`), `repository`, `pr`, `head_sha`, `decision`, `checks`, `issued_at`, `expires_at`, and single-use `nonce` (all determinable prior to submission so no post-submit GitHub `review.id` is signed). Two forms are defined: (a) a current, undismissed `@KyPython` GitHub approving review at `head_sha` carrying the signed canonical decision record + detached SSHSIG armor; (b) an owner-signed canonical record + detached signature attached or referenced outside the PR head (without mutating `head_sha`) paired with an evidence digest. A username, typed OTP, CODEOWNERS entry, plain PR-body YAML, or posted secret SHALL NOT satisfy either form; until `OSA` B1 key enrollment and demonstration complete (`OSA-8.5`), both forms SHALL report `UNVERIFIABLE_APPROVER` / `UNVERIFIED` and stay pending/blocking (`status: in_progress` or `action_required`). The same evidence requirement SHALL apply equally to waiver approvals (A11Y-4.1) and UI-downgrade approvals (OD-3) even when the diff would otherwise qualify as docs or config only. Evidence SHALL record applicable checks, results or justified N/A cases, evidence references, and protected skill IDs `qa-attention-detail`, `technical-evaluation-qa`, and `bug-identification-reporting`.

**A11Y-7.3** The design SHALL define the UI-change path filter, how `.github/workflows/a11y-human-review.yml` authenticates either evidence source under `Spec ID: OSA` rules when agents share account credentials, and how new commits invalidate stale evidence. PR-body YAML, checkboxes, and an approver name in a plain file SHALL NOT satisfy this check. Missing, stale, unverifiable, expired, revoked, replayed, or failing evidence SHALL keep a UI-changing PR blocked even when automated scanning is green. A stale approving review (dismissed or predating `head_sha`) SHALL be treated as absent. The check SHALL reevaluate Check Run `a11y-human-review` via `workflow_run` / `pull_request_review` events to blocking when invalidated and to `success` when current-revision verified proof arrives at the same `head_sha`, without requiring a new commit.

**A11Y-7.4** The manual Check Run SHALL resolve as `success` with an explicit N/A note only when no governed waiver change (`.a11y-exempt.yml`) or UI downgrade requires owner evidence AND either (1) the trusted config classifies the repository as `ui: false` with no front-end/web-serving paths touched in the PR, or (2) the PR changes only non-UI paths (such as docs, CI config, or backend/CLI files matching zero UI-change filter paths).

**A11Y-7.5** Aligned with `Spec ID: OSA` (`OSA-8.5`), until an owner-controlled user-presence key unavailable to agents is enrolled on `KyPython/ai-governance` `main` and B1 exit criteria are demonstrated, both form (a) and form (b) SHALL fail closed with `UNVERIFIABLE_APPROVER` (`UNVERIFIED`) and SHALL keep governed PRs pending/blocked rather than transitioning to `success`. No new paid or hosted service is assumed, and `.github/workflows/a11y-human-review.yml` SHALL execute zero PR code.

### §8 — Phased Rollout & Migration

**A11Y-8.1** Phase 0 (spec reconciliation) SHALL complete before any implementation begins. Only after Ky's reconciliation and approval may the authorized spec author propose the three files under `KyPython/ai-governance/specs/accessibility-enforcement/`.

**A11Y-8.2** Phase 1 SHALL plan the shared workflows, scripts, and tests in `ai-governance` per §§1–4 and §§7–10. The disposition of `buildlogic-governance` PR #42 SHALL be checked before porting diff hygiene. Caller access to central workflows under each repository's visibility and access rules SHALL be verified; access blockers SHALL be recorded. The existing toolkit and its pins SHALL be retained while callers migrate.

**A11Y-8.3** Phase 2 SHALL update existing `ai-governance` and `visit-taniti` callers to the tested central SHA, add the `edited` trigger to `visit-taniti`, and verify green PR checks before moving to enforcement. `ky-cloud-control-plane` SHALL be included in initial onboarding. `LamportLogic`, `site-forecast-app`, `claim-checker`, `AAH20/aegis-effectproof`, and remaining targets SHALL be classified by current UI and access evidence.

**A11Y-8.4** Phase 3 SHALL reconcile remaining active UI and no-UI repos against OD-4, plan `.a11y.yml` and caller scaffolding in `ky-new-repo` and `sweep.py` paths, verify actual check contexts before enabling required checks per repo, and deprecate former workflows only after confirming active callers have migrated.

**A11Y-8.5** The GatekeeperQA pilot on one frontend repo SHALL remain out of scope and is a deferred later option only. No implementation task is required.

### §9 — Diff-Hygiene CI Gate

**A11Y-9.1** The diff-hygiene gate SHALL reconcile with `KyPython/ai-governance/specs/pr-scope-manifest` (`PRS-1.1`, `PRS-3.1`). The canonical manifest source SHALL be the PR body `## Files touched` section, with a `--manifest-file` fallback strictly for `dependabot[bot]` dependency/workflow-only PRs as designed in PR #42; automated `optin.sh` and `sweep.py` PRs SHALL also emit `## Files touched` bodies so rollout PRs pass central hygiene. The committed `.pr-scope` root-file precedence in `run-diff-hygiene.js` SHALL be removed globally, along with legacy script bugs (`## Files touched` regex stopping only on `\n##` instead of `\n###`/`\n##`, the line-based `inDeps` JSON scanner missing closing `}`, and substring `includes()` dependency matching). The gate SHALL use fail-closed `git merge-base` diffing over fetched base/head commits, removing the `HEAD~1 HEAD` fallback and silent `git()` error swallowing.

**A11Y-9.2** The gate SHALL block merge on: (1) added runtime dependencies absent from the manifest/spec; (2) stray files matching `*.log`, `*.tmp`, `debug*`, `scratch*`, `.sw[op]`, `.DS_Store`, or `node_modules/`; (3) changed files outside `## Files touched`.

**A11Y-9.3** Each repository's own CI SHALL run its configured lint and formatting checks. The hardcoded `lintPassed: true` and the shared fallback linter/formatter SHALL be removed. The gate SHALL report only checks actually run.

**A11Y-9.4** The gate SHALL warn on more than 400 changed lines per file or more than 30 changed files. Automated abstraction detection is outside scope.

**A11Y-9.5** The diff-hygiene gate SHALL use the trusted revision (identified via `job.workflow_repository` and `job.workflow_sha`), read-only permissions, the fixed summary order, and warning annotations as defined in §1. This criterion is satisfied by A11Y-1.6, A11Y-1.9, and A11Y-1.10 applied to the diff-hygiene workflow.

### §10 — Evidence Capture & Enforcement

**A11Y-10.1** For each declared UI target, the gate SHALL capture and record: readiness status, raw axe report, raw Lighthouse report, exit codes, stdout/stderr, actual URL (post-redirect), commit SHA, run timestamp, `@axe-core/cli` version, `@lhci/cli` version, browser name and version, driver version, viewport dimensions, emulation settings, readiness condition and poll outcome, starting-state identifier, and SHA-256 digests of raw reports and browser/driver binaries. Stage diagnostics SHALL be written even when a build, probe, or scan stops early. Tool errors SHALL be kept distinct from valid reports containing violations.

**A11Y-10.2** `actions/upload-artifact` SHALL be attempted at the end of the `capture` job for every classified UI run, including failing runs and runs where a scan stage did not complete, using `if: always()`. Fixed retention and `if-no-files-found: error` SHALL be set, and the capture job SHALL output immutable `artifact-id`, `artifact-name`, `manifest-sha256`, `run-id`, and `run-attempt` before exiting. A valid no-UI run requires no scan artifact (`capture` is skipped and `level-a` emits the no-UI summary). A missing or invalid declaration SHALL fail classification. A failed capture stage SHALL still trigger an upload attempt of whatever diagnostics were written.

**A11Y-10.3** The independent trusted evaluator SHALL run in a separate job (`evaluate`) after `capture`, when the governance checkout succeeds. The evaluator SHALL fetch the exact artifact via `actions/download-artifact` using the immutable `artifact-id` job output (`contents: read`), verify `manifest.json` against the upstream `manifest-sha256` output plus expected run ID, attempt number, and head SHA before reading any report, and verify each per-URL report SHA-256 digest against the manifest before parsing it—treating a digest mismatch, wrong identity, missing upload output, or failed upload as corrupt evidence that blocks enforcement. The final `level-a` aggregator job (`if: always()`) SHALL fail closed if `classify`, any required `capture` stage, `upload-artifact`, or `evaluate` failed or was unexpectedly skipped, while preserving all available diagnostics. The gate SHALL fail closed for HTTP status >= 400, an empty rendered application, missing or corrupt per-URL evidence, an unexpected scanner failure, a Lighthouse `runtimeError`, or a missing, null, or invalid category score. A diagnostic log alone SHALL NOT count as a successful scan.

**A11Y-10.4** An ordinary PR SHALL be scanned against absolute thresholds on every configured URL. A first PR SHALL be able to pass without an earlier baseline report. Results SHALL be stored in run-specific, collision-free per-URL directories.

**A11Y-10.5** When a remediation comparison is performed, `baseline/<url-slug>/` and `retest/<url-slug>/` SHALL be kept separate, retaining both revisions and raw reports. Comparison SHALL require matching normalized page URL, readiness condition, viewport/emulation, and starting state. A mismatch SHALL be reported as an invalid comparison. A favorable delta SHALL NOT override a failing absolute score.

**A11Y-10.6** The GatekeeperQA product pilot SHALL remain out of scope pending a later owner decision; only the evidence-capture pattern described in §10 is in scope here. No implementation task is required.

---

## Out of Scope

- Code changes, workflow edits, and branch protection changes (require separate implementation authorization after spec approval).
- GatekeeperQA pilot (A11Y-8.5, A11Y-10.6).
- Automated detection of unrequested abstractions (human review only).
- Automated enforcement of meaningful `alt` text, logical tab/reading order, custom widget semantics, or screen-reader comprehension (routed to §7).

---

*No completion contract generated — outside this assignment.*
