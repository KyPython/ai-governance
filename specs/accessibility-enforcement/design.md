# Accessibility & Diff-Hygiene Enforcement — Design

**Spec ID: A11Y**
**Location:** `specs/accessibility-enforcement/`
**Status:** Post-audit reconciled review draft for Ky (2026-12-14). Prior Kiro text/amendments reconciled on 2026-12-13; audit blockers P0–P2 resolved below pending Ky sign-off and authorized spec PR.

Kiro-proposed implementation details are marked **[Kiro proposal]**. Deployment details that depend on runtime state not available at spec-authoring time are marked **UNVERIFIED** with the evidence needed to resolve them. Architecture proposals in this document are not evidence of deployed controls.

---

## Architecture Overview

```
Per-repo thin caller
  .github/workflows/accessibility.yml
  (pull_request [opened, synchronize, reopened, edited] -> main)
        |
        v
  KyPython/ai-governance
  .github/workflows/accessibility.reusable.yml   (workflow_call)
        |
        +-- classify job
        |       resolves base tip (origin/<base_ref>) vs head .a11y.yml for review routing; loads active .a11y-exempt.yml only from origin/<base_ref>
        |       reads .a11y.yml from head SHA (schema validation; head supplies validated config; missing head = undeclared)
        |       mode: undeclared  -> skip capture/evaluate; level-a fails closed
        |       mode: ui:false    -> no-UI pass + drift check; level-a emits summary & passes
        |       mode: ui:true     -> proceed to capture
        |
        +-- [ui:true] capture job                  (contents: read)
        |       Checks out gate scripts from job.workflow_sha; verifies script SHA-256 digests
        |       Pre-allocates loopback port step output before container launch
        |       PR-controlled build + preview run inside unprivileged container
        |         (--cap-drop=ALL, non-root, only 127.0.0.1:<port> exposed; no gate/evidence/GITHUB_* mounts)
        |       Trusted host process polls readiness, scans via pinned @axe-core/cli & @lhci/cli
        |       Stops and removes container before hashing raw reports + manifest.json
        |       upload-artifact (if: always(), if-no-files-found: error)
        |         outputs immutable artifact-id, artifact-name, manifest-sha256, run-id, run-attempt
        |
        +-- [ui:true] evaluate job                 (contents: read, separate job)
        |       actions/download-artifact by immutable artifact-id (no actions: read REST call)
        |       verifies manifest-sha256, run-id, attempt, head SHA, and every per-URL report SHA-256
        |       applies §4 waivers from origin/<base_ref> (loopback port normalized)
        |       enforces §2 thresholds; fails closed on missing/corrupt/bad-status evidence
        |
        +-- level-a aggregator job                 (if: always(), needs: [classify, capture, evaluate], contents: read)
                preserves required context `level-a / level-a` across all modes
                writes unified GITHUB_STEP_SUMMARY (A11Y-1.10 order) + ::warning:: annotations
                fails closed if classify, any capture/upload stage, or evaluate failed or skipped unexpectedly

Per-repo thin caller
  .github/workflows/accessibility.yml
  (job: diff-hygiene; pull_request [opened, synchronize, reopened, edited] -> main)
        |
        v
  KyPython/ai-governance
  .github/workflows/diff-hygiene.reusable.yml    (workflow_call, contents: read)
        |
        +-- manifest parse (PR body ## Files touched; dependabot fallback; optin/sweep body support)
        +-- scope guard / stray-file guard / JSON-parsed exact runtime-dep guard
        +-- per-repo lint/format status (never hardcoded lintPassed)
        +-- GITHUB_STEP_SUMMARY + ::warning:: annotations

Separate zero-PR-code workflow
  .github/workflows/a11y-human-review.yml
  (workflow_run Accessibility completed; pull_request_review submitted/dismissed/edited)
        |
        +-- contents: read, checks: write, pull-requests: read (+ actions: read for workflow_run)
        +-- updates GitHub Actions Check Run `a11y-human-review` (fork-safe; preserved by optin.sh --protect)
        +-- verifies Spec ID OSA OpenSSH signature / ui:false or non-UI N/A eligibility
```

**Script and test layout (governance.yml META_RE / TEST_RE):**

```
KyPython/ai-governance/
  scripts/accessibility/        <- executable gate logic + package.json/lockfile (no specs/ items)
  test/accessibility/           <- node --test suites (no specs/ items)
  .github/dependabot.yml        <- npm ecosystem entry for /scripts/accessibility
  .github/workflows/
    accessibility.reusable.yml
    diff-hygiene.reusable.yml
    a11y-human-review.yml       <- dedicated zero-PR-code Check Run reporter (§7)
    self-test.yml               <- runs: node --test test/accessibility/ (Rule 7 owner approval)
specs/accessibility-enforcement/
    requirements.md             <- no executables here
    design.md
    tasks.md
```

Legacy locations in `KyLamportLogic/buildlogic-governance` are retired only after callers have migrated (§8 / A11Y-8.4), through the authorized spec-author process for that repository.

---

## Component Details

### Classify Job

Reads `.a11y.yml` and `.a11y-exempt.yml` from two positions for distinct purposes:

| Purpose | Ref / SHA read | Decision made |
|---|---|---|
| Determine effective review path (OD-3) | `origin/<base_ref>` tip and head SHA | Compare base vs head declarations to detect a first addition, a command-bearing change, or a UI downgrade without relying on stale `pull_request.base.sha`. |
| Validate the proposed declaration | head SHA | Is the proposed config schema-valid? |
| Determine active waivers (§4) | `origin/<base_ref>` tip only | Which `.a11y-exempt.yml` waivers are active for this PR (revocations on `main` take effect immediately even on `edited` events). |

Note on `OD-3`: In `.github/workflows/governance.yml`, `.a11y.yml` is not yet matched by `CONFIG_RE`. Supporting the lighter review path for a first, schema-valid, declaration-only `ui: false` `.a11y.yml` requires an explicit, Ky-authorized update to `CONFIG_RE` / conditional policy logic in `governance.yml`.

A first declaration is validated on its own terms against the schema; comparing against `origin/<base_ref>` confirms it is new. Classification outcomes:

| `.a11y.yml` state | Classification |
|---|---|
| Missing at head or schema-invalid at head | `undeclared` (fail closed) |
| First declaration, declaration-only, `ui: false` + rationale | lighter review path; owner notice required (once `governance.yml` exemption is authorized) |
| Existing, `.a11y.yml` unchanged between base and head | retain base mode (`ui: true` runs scans; `ui: false` passes + drift check); ordinary code review |
| Existing, `ui: false` → `ui: true` | ordinary code-review path |
| Existing, `ui: true` → `ui: false` | requires Ky's explicit authenticated approval (`A11Y-7.2` / `Spec ID: OSA`) |
| Config supplies `build`/`preview` commands | ordinary code-review path |
| Mixed PR (config + other changes) | ordinary review for all non-config changes |
| A PR introducing a new waiver in `.a11y-exempt.yml` | waiver not effective for this PR; eligible only after landing on base |

### Scan Isolation and Evidence Custody (A11Y-1.8)

**[Kiro proposal — reconciled]** The `capture` job runs on a standard `ubuntu-latest` runner with `permissions: contents: read`. Within that job:

1. Gate scripts are checked out from `job.workflow_sha` to a path outside the PR workspace (e.g., `$RUNNER_TEMP/gate/`).
2. The bootstrap step independently verifies absolute gate script bytes against SHA-256 hashes pinned in the reusable workflow before invoking any script. Scripts cannot verify themselves before executing; the bootstrap step is the sole verifier.
3. A pre-launch host step allocates a free ephemeral loopback port and stores it in a step output (`steps.prep.outputs.port`) before any PR code runs. PR-controlled `build` and `preview` commands execute inside an unprivileged non-root container (`--cap-drop=ALL`, `--security-opt=no-new-privileges`, isolated workspace copy, read-only/tmpfs runtime paths), exposing ONLY `-p 127.0.0.1:<port>:<container-port>` with **no** mounts to `$RUNNER_TEMP/gate/`, `$RUNNER_TEMP/evidence/`, runner control files (`GITHUB_*`), host `/var/run/docker.sock`, or credentials/secrets.
4. The trusted host script reads `steps.prep.outputs.port` (never sourcing container-written env files), polls `http://127.0.0.1:<port>/...` for readiness up to the declared `wait_on` timeout, and skips/fails closed on non-local redirects.
5. On readiness confirmed, the trusted host process runs pinned `@axe-core/cli` (explicitly enabling `label-content-name-mismatch` when `axe-core < 4.14.0`, or pinning `>= 4.14.0`) and `@lhci/cli` against each declared URL, writing raw reports to `$RUNNER_TEMP/evidence/<url-slug>/<run-id>-<attempt>/`.
6. The preview container is stopped and removed (`docker rm -f`) before computing final report digests.
7. The trusted host process computes SHA-256 digests of each raw report file and writes `$RUNNER_TEMP/evidence/manifest.json`, then computes `manifest-sha256`.
8. The `upload-artifact` step uploads `$RUNNER_TEMP/evidence/` with `if: always()` and `if-no-files-found: error`. The `capture` job outputs immutable `artifact-id`, `artifact-name`, `manifest-sha256`, `run-id`, and `run-attempt`.

**Threat-model limit (comparable to `CGW-6.1` in `governance.yml`):** Because steps on a single `ubuntu-latest` runner share the host VM kernel, containerization blocks accidental or script-level PR interference with `$RUNNER_TEMP/gate/`, evidence files, and `GITHUB_*` runner state, without claiming hardware VM isolation against a container escape or `sudo` host abuse; untrusted report evaluation therefore executes in a separate downstream job (`evaluate`) over digest-verified artifacts.

**Failed stages:** If the build or preview fails to start, the trusted host writes diagnostics to `$RUNNER_TEMP/evidence/stage-errors.log` before the upload attempt. If readiness polling times out, diagnostics are written and the upload is still attempted. Missing per-URL scan evidence causes `evaluate` / `level-a` to fail closed.

**Reruns:** Each rerun increments the attempt number, producing a unique artifact name (`a11y-evidence-<run-id>-<attempt>`) and immutable `artifact-id`. `evaluate` downloads by `artifact-id` (`actions/download-artifact`), checks `manifest.json` against `capture.outputs.manifest-sha256`, and verifies run ID, attempt, and head SHA before reading any report.

### Trusted Evaluator & `level-a` Aggregator (A11Y-10.3, A11Y-3.1)

`evaluate` runs as a separate `contents: read` job after `capture` (using `actions/download-artifact` runtime token via `artifact-id`, requiring no `actions: read` REST call):

1. Verify downloaded `manifest.json` SHA-256 against `capture.outputs.manifest-sha256`, then check expected `run_id`, `attempt`, and `head_sha` before trusting manifest contents.
2. Verify the SHA-256 digest of each per-URL report file against `manifest.json` before parsing it. Any mismatch fails closed as corrupt evidence.
3. Read `.a11y-exempt.yml` from `origin/<base_ref>` only; normalize ephemeral container ports back to declared canonical origins before matching exact URLs and axe rule IDs (§4).
4. For each URL: enforce zero critical/serious axe violations (post-waiver) and Lighthouse >= 0.95 (independent of waivers).
5. Output structured verdict, per-URL table data, diagnostics, waivers applied, and artifact reference to the final `level-a` job (`if: always()`, `needs: [classify, capture, evaluate]`).
6. The `level-a` aggregator job emits the complete `$GITHUB_STEP_SUMMARY` in the fixed `A11Y-1.10` order (including `undeclared` fail-closed and `ui: false` no-UI passes when `capture`/`evaluate` are skipped), emits `::warning::` annotations for moderate/minor findings and pending §7 manual verification, and fails closed if `classify`, any required `capture` stage, `upload-artifact`, or `evaluate` failed or was skipped unexpectedly.

Fail-closed conditions (A11Y-10.3): HTTP >= 400 on any declared URL, empty rendered application, missing or corrupt per-URL evidence, unexpected scanner process failure, Lighthouse `runtimeError`, missing/null/invalid category score, failed upload, failed governance checkout, digest mismatch.

### Called Workflow Identity (A11Y-1.6)

The reusable workflow uses `job.workflow_repository` and `job.workflow_sha` from the GitHub job context to establish its own repository and revision. `inputs.governance-ref` defaults to `""` (empty string) so ordinary pinned callers omitting it resolve solely via `job.workflow_sha`. Gate scripts are fetched using `actions/checkout` with `ref: ${{ job.workflow_sha }}` and `repository: ${{ job.workflow_repository }}` to a path outside the PR workspace. A caller whose own repository SHA differs from the called workflow's pin is expected and succeeds; only a non-empty `governance-ref` input conflicting with `job.workflow_sha` or a bad script digest fails.

**Tests:** `test/accessibility/pin-integrity.test.mjs` covers three explicit cases: (1) caller SHA differs from the workflow pin (empty `governance-ref`) — succeeds and loads scripts at `job.workflow_sha`; (2) a non-empty `governance-ref` input conflicting with `job.workflow_sha` — fails; (3) a gate script whose bytes produce a wrong digest — fails.

### §7 Human-Verification Required Check

**Check name and registration:** **[reconciled with `ai-governance` Check Runs & `Spec ID: OSA`]** `a11y-human-review` is posted as a **GitHub Actions Check Run** (`app_id: 15368`, via `POST/PATCH /repos/{owner}/{repo}/check-runs`) by a dedicated zero-PR-code workflow `.github/workflows/a11y-human-review.yml` (permissions: `contents: read`, `checks: write`, `pull-requests: read`, plus `actions: read` if inspecting triggering `workflow_run` metadata; never checks out PR head). Using a GitHub Actions Check Run triggered from `workflow_run` avoids fork-PR `403` permission errors and ensures `scripts/optin.sh --protect` (`APP=15368`) does not drop it once updated to retain `a11y-human-review`. The Check Run starts blocking (`status: in_progress` or `completed` + `action_required`) when a PR is UI-changing, edits `.a11y-exempt.yml`, or downgrades `ui: true -> false`, transitions to `completed` (`conclusion: success`) only on verified current-revision `OSA`-aligned proof or eligible N/A state, and reverts to blocking when invalidated or `UNVERIFIABLE_APPROVER`.

**Concrete reevaluation events:** `.github/workflows/a11y-human-review.yml` runs on base branch only on `workflow_run` (`workflows: ["Accessibility"]`, `types: [completed]`, fork-safe) and `pull_request_review` (`types: [submitted, dismissed, edited]`). Each run fetches the current PR head SHA, `.a11y.yml` / `.a11y-exempt.yml` diff against `origin/<base_ref>`, and latest evidence directly from GitHub without cached approval state.

**Two supported evidence forms (A11Y-7.2, aligned with `Spec ID: OSA`):** Both forms verify a canonical sorted-key JSON decision record (`purpose: "a11y-human-review"`, `repository`, `pr`, `head_sha`, `decision`, `checks`, `issued_at`, `expires_at`, single-use `nonce`) in dedicated namespace `ai-governance-a11y-review@v1` (`OSA-2.5`) using OpenSSH `ssh-keygen -Y verify` against `KyPython/ai-governance` `main` pinned `allowed_signers` + revocation list (or `agent_vault/token.py` `ed25519_verify` Candidate B per `OSA-9.3`). All record fields are known before submitting a GitHub review—post-submit server `review.id` is NOT signed, eliminating submit-then-edit loops.

| Form | What it is | Human-distinguishing & OSA requirement |
|---|---|---|
| (a) GitHub approving review | A current, undismissed GitHub PR `APPROVE` review from `@KyPython` at `head_sha`, accompanied in its review body by the signed canonical decision record + detached SSHSIG armor (`ai-governance-a11y-review@v1`) | Verified against pinned `main` key + revocation list + non-expired `expires_at` + unconsumed `nonce`. Username, typed OTP, CODEOWNERS entry, or unverified shared-account approval is rejected. Fails closed as `UNVERIFIABLE_APPROVER` / `UNVERIFIED` until `OSA` B1 key enrollment and demonstration complete (`OSA-8.5`). |
| (b) Owner-signed artifact | An out-of-band signed canonical decision record + detached signature referenced from outside PR head commits (so `head_sha` stays fixed) paired with the evidence digest | Uses the exact same `OSA` pinned key on `KyPython/ai-governance` `main`, dedicated namespace, expiry, and revocation rules. Fails closed as `UNVERIFIABLE_APPROVER` / `UNVERIFIED` until `OSA` B1 completes; `$0` cost, no new paid/hosted service. |

**Stale and dismissed evidence:**
- A dismissed GitHub approving review is treated as absent.
- A review predating the current head SHA (submitted before the most recent `synchronize` event) is treated as stale (`OWNER_SIGNATURE_WRONG_SUBJECT`).
- A new commit (`synchronize` event) invalidates any prior approval; the Check Run reverts to blocking.
- At the same `head_sha`, submitting valid `OSA`-verified evidence transitions the Check Run to `success`; dismissal, expiry, revocation, or replay reverts it to blocking.

**N/A path (A11Y-7.4):** When **no** governed `.a11y-exempt.yml` change or `ui: true -> false` downgrade requires owner proof, the Check Run resolves as `completed` (`conclusion: success`) with an explicit N/A note if **either** (1) `.a11y.yml` classifies the repository as `ui: false` and the PR modifies no front-end/web-serving paths matching the UI-change filter, **or** (2) the PR changes only non-UI paths (docs, CI workflows, backend/CLI scripts matching zero UI-change filter paths).

**Human-authentication gap (`Spec ID: OSA` / `OSA-8.5`):** Until Ky establishes an owner-controlled signing key on a device agents cannot reach, pins its public key on `KyPython/ai-governance` `main`, and completes the `OSA-8` B1 demonstration, `a11y-human-review` MUST fail closed with `UNVERIFIABLE_APPROVER` (`UNVERIFIED`) on all UI-changing, waiver-changing, and UI-downgrade PRs.

**UI-change path filter:** **[Kiro proposal]** A PR is classified as UI-changing when it modifies any file matching the declared `urls[]`-serving paths (from `.a11y.yml`) or configured front-end source path globs. Exact repo path patterns must be confirmed by Ky before Task 31 executes — **UNVERIFIED**. Any `.a11y-exempt.yml` change or `ui: true -> false` downgrade always requires `OSA` proof regardless of filter outcome.

---

## WCAG 2.2 Level A Coverage Table (31 Criteria)

Automated coverage reflects `@axe-core/cli` rules tagged `wcag2a`, `wcag21a`, `wcag22a` (pinned `4.10.x`: `label-content-name-mismatch` for SC 2.5.3 is experimental and disabled by default in `4.10.x`—enable explicitly or upgrade to `>= 4.14.0`; SC 3.3.1 has no dedicated `wcag331` automated rule in `axe-core`). `partial` means axe detects specific DOM/ARIA/deprecated-element patterns but not full semantic compliance. `manual-only` means no dedicated automated WCAG Level A rule applies. Every `partial` and `manual-only` criterion maps directly to a numbered step in §7.

| SC | Name | Coverage | §7 Procedure |
|---|---|---|---|
| 1.1.1 | Non-text Content | partial | NVDA/VoiceOver: step 3 (alt text); manual confirms meaning |
| 1.2.1 | Audio-only and Video-only (Prerecorded) | manual-only | Visual/Media: step 3 (transcript/equivalent) |
| 1.2.2 | Captions (Prerecorded) | manual-only | Visual/Media: step 4 (captions present and accurate) |
| 1.2.3 | Audio Description or Media Alternative (Prerecorded) | manual-only | Visual/Media: step 5 (audio description or transcript) |
| 1.3.1 | Info and Relationships | partial | NVDA/VoiceOver: step 2 (landmarks, headings, labels); reading order requires human |
| 1.3.2 | Meaningful Sequence | manual-only | Keyboard: step 1 (visual order matches DOM order) |
| 1.3.3 | Sensory Characteristics | manual-only | Visual/Media: step 1 (no instruction relies on shape/color/location alone) |
| 1.4.1 | Use of Color | partial | Visual/Media: step 2 (axe `link-in-text-block` checks inline links; human confirms non-link color cues) |
| 1.4.2 | Audio Control | partial | Visual/Media: step 6 (axe `no-autoplay-audio` checks media tags; human checks custom JS audio) |
| 2.1.1 | Keyboard | partial | Keyboard: steps 1–4 (axe checks image maps/scrollable regions; human verifies full nav & traps) |
| 2.1.2 | No Keyboard Trap | manual-only | Keyboard: step 4 (Escape exits all focus traps) |
| 2.1.4 | Character Key Shortcuts | manual-only | Keyboard: step 5 (single-character shortcuts can be remapped or disabled) |
| 2.2.1 | Timing Adjustable | partial | Visual/Media: step 7 (axe `meta-refresh` flags delayed refreshes; human checks JS time limits) |
| 2.2.2 | Pause, Stop, Hide | partial | Visual/Media: step 8 (axe `blink`/`marquee` flags deprecated tags; human checks CSS/JS motion) |
| 2.3.1 | Three Flashes or Below Threshold | manual-only | Visual/Media: steps 9–10 (no content flashes > 3 times/second) |
| 2.4.1 | Bypass Blocks | partial | Keyboard: step 8 (axe `bypass` detects landmarks/skip link; human confirms skip target works) |
| 2.4.2 | Page Titled | partial | Visual/Media: step 17 (axe `document-title` checks non-empty `<title>`; human confirms accuracy) |
| 2.4.3 | Focus Order | manual-only | Keyboard: step 1 (logical focus sequence) |
| 2.4.4 | Link Purpose (In Context) | partial | NVDA/VoiceOver: step 7 (axe `link-name` checks discernible text; human confirms contextual purpose) |
| 2.5.1 | Pointer Gestures | manual-only | Visual/Media: step 11 (multi-point gestures have single-pointer alternative) |
| 2.5.2 | Pointer Cancellation | manual-only | Visual/Media: step 12 (down-event does not complete action; up-event used or abortable) |
| 2.5.3 | Label in Name | partial | NVDA/VoiceOver: step 2 (explicitly enable `label-content-name-mismatch` if `< 4.14.0`; human confirms visible label in accessible name) |
| 2.5.4 | Motion Actuation | manual-only | Visual/Media: step 13 (device-motion functions have UI alternative) |
| 3.1.1 | Language of Page | partial | Visual/Media: step 18 + NVDA/VoiceOver: step 7 (axe validates `lang`; human confirms prose match) |
| 3.2.1 | On Focus | manual-only | Keyboard: step 6 (focus does not trigger unexpected context change) |
| 3.2.2 | On Input | manual-only | Keyboard: step 7 (input does not auto-submit or change context without warning) |
| 3.2.6 | Consistent Help | manual-only | Visual/Media: step 14 (help links appear in consistent location across pages) |
| 3.3.1 | Error Identification | manual-only | Visual/Media: step 15 (no dedicated `wcag331` axe rule; human confirms error identifies field and describes issue) |
| 3.3.2 | Labels or Instructions | partial | Visual/Media: step 19 (axe checks label associations; human confirms visible labels & instructions) |
| 3.3.7 | Redundant Entry | manual-only | Visual/Media: step 16 (users not asked to re-enter previously provided information without necessity) |
| 4.1.2 | Name, Role, Value | partial | NVDA/VoiceOver: step 6 (axe checks ARIA/native name & role; human tests custom controls & state updates) |

---

## §7 Manual Verification Procedures

### Keyboard-Only Pass

1. Navigate through every interactive element using Tab and Shift-Tab. Confirm visible focus indicator at each stop. Confirm visual order matches DOM traversal order (SC 1.3.2).
2. Activate buttons and links with Enter; toggle controls (checkboxes, radios, switches) with Space.
3. Close modals, menus, and dialogs with Escape. Confirm focus returns to the trigger element.
4. Confirm no keyboard trap exists outside intended modal/menu scopes (SC 2.1.2).
5. Test any single-character keyboard shortcut: confirm it can be remapped to a non-printable key or disabled (SC 2.1.4). Mark N/A if no single-character shortcuts exist.
6. Tab through or mouse-hover each focusable element and confirm no context change occurs on focus alone (SC 3.2.1).
7. Change each form input and confirm no automatic form submission or unexpected navigation occurs (SC 3.2.2). Mark N/A if no form inputs exist.
8. Activate any skip-to-content link and confirm keyboard focus moves directly to the `<main>` content target (SC 2.4.1). Mark N/A if a single-landmark view contains no repeated navigation blocks.
9. Mark this entire procedure N/A if the PR introduces no interactive elements.

### NVDA/VoiceOver Spot-Check

1. Enable NVDA (Windows) or VoiceOver (macOS/iOS) with default settings.
2. Navigate to each changed page. Confirm headings (`h1`–`h6`), landmark regions (`main`, `nav`, `header`, `footer`), and form labels are announced correctly (SC 1.3.1). Confirm visible label text is contained within the announced accessible name for each labeled control (SC 2.5.3 — supplement to axe `label-content-name-mismatch`).
3. For each image in scope: confirm meaningful images announce descriptive alt text; confirm decorative images are silenced (SC 1.1.1).
4. For any video with audio added: confirm captions are present and accurately reflect dialogue and sound cues (SC 1.2.2). Mark N/A if no prerecorded synchronized media added.
5. For any video or audio-only content added: confirm audio description track or full transcript is provided (SC 1.2.3 / SC 1.2.1). Mark N/A if no prerecorded media added.
6. **Custom controls (SC 4.1.2):** For each custom widget (slider, combobox, date picker, tab panel, tree, or other non-native control): confirm screen reader announces the correct role (e.g., "slider", "combobox"), the current value or state, and the accessible name matching or containing the visible label. Activate the control via keyboard and confirm state change is announced. Mark N/A if no custom controls added.
7. Traverse links using Tab or rotor and confirm link text together with programmatic context clarifies each destination (SC 2.4.4); confirm screen reader pronunciation respects declared `<html lang>` prose language (SC 3.1.1). Mark N/A if no links or language changes added.
8. Mark this entire procedure N/A if the PR introduces no content consumed by a screen reader.

### Visual/Media/Timing/Cognitive Spot-Check

1. **1.3.3 Sensory Characteristics:** Confirm no instruction relies solely on shape, color, size, or spatial location (e.g., "click the round button" with no other identifier). Mark N/A if no instructions added.
2. **1.4.1 Use of Color:** Confirm no information is conveyed by color alone (e.g., error states use an icon or text in addition to red). Mark N/A if no color-coded information added.
3. **1.2.1 Audio/Video-only (Prerecorded):** Confirm transcript or equivalent alternative provided. Mark N/A if no audio/video-only content added.
4. **1.2.2 Captions (Prerecorded):** Confirm captions present and accurate (see NVDA/VoiceOver step 4). Mark N/A if no synchronized media added.
5. **1.2.3 Audio Description or Media Alternative (Prerecorded):** Confirm audio description or transcript provided (see NVDA/VoiceOver step 5). Mark N/A if no synchronized media added.
6. **1.4.2 Audio Control:** Confirm any audio that plays automatically for more than 3 seconds can be paused, stopped, or reduced in volume independently of system volume. Mark N/A if no auto-playing audio added.
7. **2.2.1 Timing Adjustable:** Confirm any time limit can be extended (at least 10×), adjusted, or disabled. Mark N/A if no time limits present.
8. **2.2.2 Pause, Stop, Hide:** Confirm moving, blinking, scrolling, or auto-updating content can be paused, stopped, or hidden. Mark N/A if no such content added.
9. **2.3.1 Three Flashes:** Confirm no content flashes more than three times per second. Mark N/A if no flashing content added.
10. **2.3.1 (continued):** Use the Photosensitive Epilepsy Analysis Tool (PEAT) or manual frame inspection for any animated content. Mark N/A if no animation added.
11. **2.5.1 Pointer Gestures:** Confirm multi-point gestures (pinch, two-finger swipe) have a single-pointer alternative (button, single tap). Mark N/A if no gestural controls added.
12. **2.5.2 Pointer Cancellation:** Confirm that for each UI element that activates on pointer down: either no down-event action occurs, the action is on the up-event and can be aborted by dragging away, or the down-event action is reversible. Mark N/A if no pointer-activated controls added.
13. **2.5.4 Motion Actuation:** Confirm device-motion or device-orientation functions (shake, tilt) have an equivalent UI control and can be disabled. Mark N/A if no motion actuation used.
14. **3.2.6 Consistent Help:** Confirm help links, contact information, and self-help tools appear in a consistent location across all pages. Mark N/A if no help mechanisms present.
15. **3.3.1 Error Identification:** Confirm each error message identifies the specific form field in error and describes the issue in text. Mark N/A if no form submission added.
16. **3.3.7 Redundant Entry:** Confirm users are not asked to re-enter information already provided in the same session without necessity. Mark N/A if no multi-step forms present.
17. **2.4.2 Page Titled:** Confirm every changed page `<title>` accurately identifies the page topic or purpose. Mark N/A if no full HTML document/route changed.
18. **3.1.1 Language of Page:** Confirm declared `<html lang="...">` matches the primary human reading language of visible prose. Mark N/A if no HTML document wrapper changed.
19. **3.3.2 Labels or Instructions:** Confirm visible labels and required input format/constraint instructions are present before or alongside every form control. Mark N/A if no form inputs added.

---

## Reusable Accessibility Acceptance Criteria Block (A11Y-5.1)

Paste this block into any future UI spec before implementation.

```markdown
## Accessibility Acceptance Criteria

### Automated gates (run on every PR)
- Zero critical/serious axe violations (WCAG 2.2 Level A, post-waiver) across all declared URLs.
- Lighthouse accessibility score >= 0.95 on every declared URL individually.
- `.a11y.yml` present, schema-valid, and declares all pages under test.

### Pages under test
<!-- List explicit URL paths here, e.g. /, /login, /dashboard -->

### Keyboard reachability
- All interactive elements reachable via Tab / Shift-Tab.
- Buttons and links activated with Enter; toggles with Space.
- Escape closes modals/menus and restores focus to the trigger element.
- Visible focus indicator present at every focusable element.
- Single-character shortcuts remappable or disabled.

### Labeled controls
- Every `<input>`, `<select>`, and `<textarea>` has an explicit `<label>` or `aria-label`.
- Icon-only buttons have an accessible name.
- Custom controls expose correct name, role, and state to assistive technology.

### Language and text alternatives
- `<html lang="...">` present and correct; declared language matches page content.
- Informational images have meaningful `alt` text; decorative images use `alt=""`.
- Page `<title>` present and describes the page content.

### Manual checklist (§7 — required for UI-changing PRs)
- Keyboard-only pass completed and recorded (all 9 steps / 1–8 active checks or justified N/A).
- NVDA/VoiceOver spot-check completed and recorded (all 8 steps / 1–7 active checks or justified N/A).
- Visual/Media/Timing/Cognitive spot-check completed and recorded (all 19 steps or justified N/A).
- Evidence bound to this PR's head SHA and recorded as either an authenticated `@KyPython` review with `Spec ID: OSA`-aligned detached signature (form a) or an owner-signed out-of-band artifact (form b). Both require an owner-controlled key pinned on `KyPython/ai-governance` `main`.
```

---

## Testing Strategy

Each acceptance criterion maps to a test location in `test/accessibility/` or a documented disposition. No test files live under `specs/`. All tests run via `node --test` through `.github/workflows/self-test.yml`.

| Criterion | Disposition | Test file (proposed) |
|---|---|---|
| A11Y-1.1 | Integration test | `test/accessibility/workflow-caller.test.mjs` |
| A11Y-1.2 | Unit test | `test/accessibility/classify.test.mjs` |
| A11Y-1.3 | Unit test | `test/accessibility/classify.test.mjs` |
| A11Y-1.4 | Unit test | `test/accessibility/classify.test.mjs` |
| A11Y-1.5 | Unit test | `test/accessibility/url-validation.test.mjs` |
| A11Y-1.6 | Unit test | `test/accessibility/pin-integrity.test.mjs` |
| A11Y-1.7 | Unit test | `test/accessibility/dep-manifest.test.mjs` |
| A11Y-1.8 | Integration test | `test/accessibility/isolation.test.mjs` |
| A11Y-1.9 | Unit test | `test/accessibility/permissions.test.mjs` |
| A11Y-1.10 | Unit test | `test/accessibility/summary-order.test.mjs` |
| A11Y-2.1 | Covered by A11Y-2.2 through A11Y-2.5 collectively | — |
| A11Y-2.2 | Unit test | `test/accessibility/evaluator.test.mjs` |
| A11Y-2.3 | Unit test | `test/accessibility/evaluator.test.mjs` |
| A11Y-2.4 | Unit test | `test/accessibility/determinism.test.mjs` |
| A11Y-2.5 | Manual review by Ky: coverage table completeness in design.md | — |
| A11Y-3.1 | Integration test (`level-a` aggregator & Check Context table) | `test/accessibility/workflow-caller.test.mjs` |
| A11Y-3.2 | Docs / manual: rollout runbook in tasks.md | — |
| A11Y-3.3 | Integration test | `test/accessibility/manual-check.test.mjs` |
| A11Y-3.4 | Docs: tasks.md Phase 2 caller tracking | — |
| A11Y-4.1 | Requires same `Spec ID: OSA` owner-presence proof as A11Y-7.2; enforced via `.github/workflows/a11y-human-review.yml` Check Run; blocked (`UNVERIFIABLE_APPROVER`) until B1 key established | — |
| A11Y-4.2 | Unit test | `test/accessibility/waivers.test.mjs` |
| A11Y-4.3 | Unit test | `test/accessibility/waivers.test.mjs` |
| A11Y-4.4 | Unit test | `test/accessibility/waivers.test.mjs` |
| A11Y-5.1 | Manual review by Ky: criteria block present and complete in design.md | — |
| A11Y-6.1 | Manual review during PR review (HTML semantics, no clickable divs) | — |
| A11Y-6.2 | Integration test | `test/accessibility/diff-hygiene.test.mjs` |
| A11Y-7.1 | Manual review by Ky: procedure completeness in design.md | — |
| A11Y-7.2 | Integration test | `test/accessibility/manual-check.test.mjs` |
| A11Y-7.3 | Unit test | `test/accessibility/manual-check.test.mjs` |
| A11Y-7.4 | Unit test | `test/accessibility/manual-check.test.mjs` |
| A11Y-7.5 | Unit test + Docs: fail-closed `UNVERIFIABLE_APPROVER` (`Spec ID: OSA`); Task 32 builds check reporter only; no key enrollment until `OSA-8` B1 closure | `test/accessibility/manual-check.test.mjs` |
| A11Y-8.1 | Docs: phase gate in tasks.md | — |
| A11Y-8.2 | Docs: tasks.md Phase 1 | — |
| A11Y-8.3 | Docs: tasks.md Phase 2 | — |
| A11Y-8.4 | Docs: tasks.md Phase 3 | — |
| A11Y-8.5 | Non-goal: no task required | — |
| A11Y-9.1 | Unit test | `test/accessibility/diff-hygiene.test.mjs` |
| A11Y-9.2 | Unit test | `test/accessibility/diff-hygiene.test.mjs` |
| A11Y-9.3 | Unit test | `test/accessibility/diff-hygiene.test.mjs` |
| A11Y-9.4 | Unit test | `test/accessibility/diff-hygiene.test.mjs` |
| A11Y-9.5 | Covered by A11Y-1.6, A11Y-1.9, A11Y-1.10 applied to diff-hygiene workflow | — |
| A11Y-10.1 | Unit test | `test/accessibility/evidence.test.mjs` |
| A11Y-10.2 | Integration test | `test/accessibility/evidence.test.mjs` |
| A11Y-10.3 | Unit test | `test/accessibility/evaluator.test.mjs` |
| A11Y-10.4 | Unit test | `test/accessibility/evaluator.test.mjs` |
| A11Y-10.5 | Unit test | `test/accessibility/remediation.test.mjs` |
| A11Y-10.6 | Non-goal: no task required | — |

---

## Fleet Inventory (Seeded from December 7 Observations — Historical)

UNVERIFIED: Recheck repository visibility, fork/archive status, owner access, open PRs, required checks, and caller pins before any rollout step.

| Repository | Owner | UI? | `.a11y.yml`? | Caller? | Required checks (Dec 7) | Notes |
|---|---|---|---|---|---|---|
| `KyPython/ai-governance` | KyPython | No | Yes (`ui:false`) | Yes (pinned SHA) | `ai-governance / verdict`, `diff-hygiene / hygiene` | PR #342 open (edited trigger) |
| `KyPython/visit-taniti` | KyPython | Yes (7 URLs) | Yes (`ui:true`) | Yes (pinned `24efd08`) | `ai-governance / verdict` only | Grace mode; missing `edited` trigger |
| `KyPython/claim-checker` | KyPython | UNVERIFIED | No | No | `ai-governance / verdict`, `test` | Requires classification |
| `KyPython/site-forecast-app` | KyPython | UNVERIFIED | No | No | UNVERIFIED | Requires classification |
| `KyPython/repair-bench` | KyPython | UNVERIFIED | No | No | UNVERIFIED | Requires classification |
| `KyPython/pr-night-watchman` | KyPython | UNVERIFIED | No | No | UNVERIFIED | Requires classification |
| `KyPython/odin-tasks` | KyPython | UNVERIFIED | No | No | UNVERIFIED | Requires classification |
| `KyPython/physical-engineering` | KyPython | UNVERIFIED | No | No | UNVERIFIED | Requires classification |
| `KyPython/repo-starter` | KyPython | UNVERIFIED | No | No | UNVERIFIED | Requires classification |
| `KyPython/KyPython` | KyPython | UNVERIFIED | No | No | UNVERIFIED | Profile repo; reconcile per OD-4 / Task 46 |
| `KyLamportLogic/buildlogic-governance` | KyLamportLogic | No (CI only) | No | No | 0 required; org ruleset no status checks | PR #42 open; legacy script/test home |
| `KyLamportLogic/LamportLogic` | KyLamportLogic | UNVERIFIED | No | No | `verify`, `gitleaks`, `Snyk`, `semgrep`, `pr-size`, `security/verdict` | WCAG 2.2 A/AA in existing spec |
| `KyLamportLogic/ky-cloud-control-plane` | KyLamportLogic | UNVERIFIED | No | No | `ai-governance / verdict` only | Phase 2 target |
| `KyLamportLogic/scribe-note-audit` | KyLamportLogic | UNVERIFIED | No | No | UNVERIFIED | Requires classification |
| `KyLamportLogic/adaption-authz-simulator` | KyLamportLogic | UNVERIFIED | No | No | UNVERIFIED | Requires classification |
| `AAH20/aegis-effectproof` | AAH20 | UNVERIFIED | No | No | None (Dec 7) | External; verify owner access and eligibility before rollout — UNVERIFIED |

Forks and archives are excluded per OD-4 — UNVERIFIED (confirm fork/archive status per repo before finalizing exclusion list).

---

## Check Context Reference

| Workflow | Job / check name | GitHub check context |
|---|---|---|
| `accessibility.reusable.yml` | `level-a` (final `if: always()` aggregator over `classify`, `capture`, `evaluate`) | `level-a / level-a` |
| `diff-hygiene.reusable.yml` | `hygiene` | `diff-hygiene / hygiene` |
| `.github/workflows/a11y-human-review.yml` | `a11y-human-review` (`checks: write` via `workflow_run` & `pull_request_review`) | `a11y-human-review` (GitHub Actions Check Run; `optin.sh --protect` must retain it) |

`accessibility/level-a` is not a valid context and must not be used in ruleset configuration.

---

## Security Constraints Summary

- `contents: read` throughout all `classify`, `capture`, `evaluate`, `level-a`, and `diff-hygiene` jobs (`actions/download-artifact` uses in-run runtime token via `artifact-id`).
- PR-controlled `build` and `preview` run inside an unprivileged non-root container (`--cap-drop=ALL`, `--security-opt=no-new-privileges`, no host mounts to `$RUNNER_TEMP/gate/`, evidence, `GITHUB_*`, or `/var/run/docker.sock`), acknowledging shared `ubuntu-latest` host-runner limits comparable to `CGW-6.1`; untrusted report evaluation happens in a separate downstream job over SHA-256 verified artifacts.
- Untrusted values (PR title, body, branch name) are escaped before interpolation into annotations or summaries.
- Active waivers are locked to `origin/<base_ref>` tip; a PR cannot waive its own violations and base deletions apply on `edited` events.
- Called workflow identity is established via `job.workflow_repository` and `job.workflow_sha`, not `github.sha`, with empty default `governance-ref: ""`.
- Human-verification owner-presence proof aligns with `Spec ID: OSA` (`UNVERIFIABLE_APPROVER` / `UNVERIFIED` until key enrollment + `OSA-8` B1 demonstration on `KyPython/ai-governance` `main`), emitted via zero-PR-code `.github/workflows/a11y-human-review.yml` Check Run.
- External target (`AAH20/aegis-effectproof`) requires verified owner access before any workflow installation — UNVERIFIED.
