import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EVALUATOR_CLI_PATH = fileURLToPath(
  new URL("../../scripts/accessibility/evaluator.js", import.meta.url),
);
const REPO_ROOT = path.resolve(path.dirname(EVALUATOR_CLI_PATH), "../..");

import {
  LIGHTHOUSE_MIN_SCORE,
  VERIFY_ERROR_CODES,
  evaluateEvidence,
  evaluateStageGate,
  formatEvaluatorGithubOutputs,
  readAndVerifyManifest,
} from "../../scripts/accessibility/evaluator.js";
import {
  appendStageError,
  finalizeEvidenceManifest,
  recordUrlEvidence,
  sha256Bytes,
} from "../../scripts/accessibility/evidence.js";
import {
  loadBaseWaivers,
  validateWaivers,
} from "../../scripts/accessibility/waivers.js";

function makeTempDir(t, prefix = "a11y-evaluator-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const VALID_HEAD_SHA = "a".repeat(40);
const VALID_MANIFEST_SHA = "b".repeat(64);

// --- Slice 1: Upstream handoff metadata fail-closed & diagnostic preservation (A11Y-10.3) ---

describe("A11Y-10.3: upstream handoff metadata validation and diagnostic preservation", () => {
  it("A11Y-10.3: fails closed on failed upload, missing artifactId, failed governance checkout, or invalid handoff fields while preserving diagnostics", async (t) => {
    const root = makeTempDir(t);
    const evidenceDir = path.join(root, "evidence");
    fs.mkdirSync(evidenceDir, { recursive: true });
    appendStageError({
      evidenceRoot: evidenceDir,
      stage: "capture",
      message: "Container build failed before artifact upload",
      exitCode: 2,
      stderr: "fatal: build exited 2",
      timestamp: "2026-12-15T19:00:00.000Z",
    });

    const uploadFailed = await evaluateEvidence({
      evidenceDir,
      uploadSucceeded: false,
      artifactId: "",
      expectedManifestSha256: VALID_MANIFEST_SHA,
      expectedRunId: "1001",
      expectedAttempt: 1,
      expectedHeadSha: VALID_HEAD_SHA,
      governanceCheckoutSucceeded: true,
      stageErrors: [{ stage: "upload", message: "actions/upload-artifact exited 1" }],
    });

    assert.equal(uploadFailed.ok, false);
    assert.equal(uploadFailed.passed, false);
    assert.equal(uploadFailed.verdict, "fail");
    assert.equal(uploadFailed.corruptEvidence, true);
    assert.equal(uploadFailed.failureCode, VERIFY_ERROR_CODES.E_UPLOAD_FAILED);
    assert.ok(
      uploadFailed.stageErrors.some((e) => String(e.message || e).includes("upload-artifact exited 1")),
      "upstream stageErrors must be retained",
    );
    assert.ok(
      uploadFailed.stageErrors.some((e) => String(e.message || e).includes("Container build failed")),
      "stage-errors.log diagnostics must be retained even when upload failed",
    );
    assert.match(uploadFailed.summaryMarkdown, /Stage errors/);
    assert.match(uploadFailed.summaryMarkdown, /Container build failed/);

    const missingArtifactId = await evaluateEvidence({
      evidenceDir,
      uploadSucceeded: true,
      artifactId: "   ",
      expectedManifestSha256: VALID_MANIFEST_SHA,
      expectedRunId: "1001",
      expectedAttempt: 1,
      expectedHeadSha: VALID_HEAD_SHA,
    });
    assert.equal(missingArtifactId.passed, false);
    assert.equal(missingArtifactId.corruptEvidence, true);
    assert.equal(missingArtifactId.failureCode, VERIFY_ERROR_CODES.E_MISSING_ARTIFACT_ID);

    const checkoutFailed = await evaluateEvidence({
      evidenceDir,
      uploadSucceeded: true,
      artifactId: "99887766",
      expectedManifestSha256: VALID_MANIFEST_SHA,
      expectedRunId: "1001",
      expectedAttempt: 1,
      expectedHeadSha: VALID_HEAD_SHA,
      governanceCheckoutSucceeded: false,
    });
    assert.equal(checkoutFailed.passed, false);
    assert.equal(checkoutFailed.failureCode, VERIFY_ERROR_CODES.E_CHECKOUT_FAILED);

    for (const badHandoff of [
      { expectedManifestSha256: "not-hex" },
      { expectedRunId: "../escape" },
      { expectedAttempt: 0 },
      { expectedHeadSha: "abc123" },
    ]) {
      const res = await evaluateEvidence({
        evidenceDir,
        uploadSucceeded: true,
        artifactId: "99887766",
        expectedManifestSha256: VALID_MANIFEST_SHA,
        expectedRunId: "1001",
        expectedAttempt: 1,
        expectedHeadSha: VALID_HEAD_SHA,
        ...badHandoff,
      });
      assert.equal(res.passed, false);
      assert.equal(res.corruptEvidence, true);
      assert.equal(res.failureCode, VERIFY_ERROR_CODES.E_INVALID_HANDOFF);
    }
  });
});

// --- Slice 2: Manifest SHA-256 custody BEFORE parsing & artifact identity verification (A11Y-10.3) ---

describe("A11Y-10.3: manifest custody verification before parsing and artifact identity binding", () => {
  it("A11Y-10.3: verifies manifest.json SHA-256 BEFORE JSON.parse and rejects missing, tampered, symlinked, or prototype-polluted manifests", async (t) => {
    const root = makeTempDir(t);
    const missingDir = path.join(root, "missing-evidence");
    fs.mkdirSync(missingDir, { recursive: true });

    const missingRes = await evaluateEvidence({
      evidenceDir: missingDir,
      uploadSucceeded: true,
      artifactId: "551100",
      expectedManifestSha256: VALID_MANIFEST_SHA,
      expectedRunId: "1001",
      expectedAttempt: 1,
      expectedHeadSha: VALID_HEAD_SHA,
    });
    assert.equal(missingRes.passed, false);
    assert.equal(missingRes.corruptEvidence, true);
    assert.equal(missingRes.failureCode, VERIFY_ERROR_CODES.E_MISSING_MANIFEST);

    // Tampered manifest with invalid JSON syntax MUST fail on digest mismatch BEFORE JSON.parse
    const tamperedDir = path.join(root, "tampered-evidence");
    fs.mkdirSync(tamperedDir, { recursive: true });
    fs.writeFileSync(path.join(tamperedDir, "manifest.json"), "{ not-valid-json", "utf8");
    const tamperedRes = await evaluateEvidence({
      evidenceDir: tamperedDir,
      uploadSucceeded: true,
      artifactId: "551100",
      expectedManifestSha256: VALID_MANIFEST_SHA,
      expectedRunId: "1001",
      expectedAttempt: 1,
      expectedHeadSha: VALID_HEAD_SHA,
    });
    assert.equal(tamperedRes.passed, false);
    assert.equal(tamperedRes.corruptEvidence, true);
    assert.equal(tamperedRes.failureCode, VERIFY_ERROR_CODES.E_MANIFEST_DIGEST_MISMATCH);
    assert.doesNotMatch(tamperedRes.errors.join(" "), /SyntaxError|JSON/i);

    // Symlinked manifest.json -> E_SYMLINK_ESCAPE
    const symlinkDir = path.join(root, "symlink-evidence");
    fs.mkdirSync(symlinkDir, { recursive: true });
    const outsideManifest = path.join(root, "outside.json");
    const validManifestBytes = JSON.stringify({
      runId: "1001",
      attempt: 1,
      commitSha: VALID_HEAD_SHA,
      records: [],
    });
    fs.writeFileSync(outsideManifest, validManifestBytes, "utf8");
    fs.symlinkSync(outsideManifest, path.join(symlinkDir, "manifest.json"));
    const symlinkRes = await evaluateEvidence({
      evidenceDir: symlinkDir,
      uploadSucceeded: true,
      artifactId: "551100",
      expectedManifestSha256: sha256Bytes(validManifestBytes),
      expectedRunId: "1001",
      expectedAttempt: 1,
      expectedHeadSha: VALID_HEAD_SHA,
    });
    assert.equal(symlinkRes.passed, false);
    assert.equal(symlinkRes.corruptEvidence, true);
    assert.equal(symlinkRes.failureCode, VERIFY_ERROR_CODES.E_SYMLINK_ESCAPE);

    // Symlinked evidenceDir itself -> E_SYMLINK_ESCAPE
    const symlinkRoot = path.join(root, "symlink-root");
    fs.symlinkSync(tamperedDir, symlinkRoot);
    const symlinkRootRes = readAndVerifyManifest({
      evidenceDir: symlinkRoot,
      expectedManifestSha256: VALID_MANIFEST_SHA,
      expectedRunId: "1001",
      expectedAttempt: 1,
      expectedHeadSha: VALID_HEAD_SHA,
    });
    assert.equal(symlinkRootRes.ok, false);
    assert.equal(symlinkRootRes.failureCode, VERIFY_ERROR_CODES.E_SYMLINK_ESCAPE);

    // Valid digest but prototype-polluting __proto__ key -> E_CORRUPT_MANIFEST
    const protoDir = path.join(root, "proto-evidence");
    fs.mkdirSync(protoDir, { recursive: true });
    const protoBytes = '{"runId":"1001","attempt":1,"commitSha":"' + VALID_HEAD_SHA + '","__proto__":{"admin":true},"records":[]}';
    fs.writeFileSync(path.join(protoDir, "manifest.json"), protoBytes, "utf8");
    const protoRes = readAndVerifyManifest({
      evidenceDir: protoDir,
      expectedManifestSha256: sha256Bytes(protoBytes),
      expectedRunId: "1001",
      expectedAttempt: 1,
      expectedHeadSha: VALID_HEAD_SHA,
    });
    assert.equal(protoRes.ok, false);
    assert.equal(protoRes.failureCode, VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST);
  });

  it("A11Y-10.3: fails closed on wrong artifact identity (runId, attempt, headSha, or recorded artifactId) and does not let stage-errors.log alone pass", async (t) => {
    const root = makeTempDir(t);
    const evidenceDir = path.join(root, "evidence");
    fs.mkdirSync(evidenceDir, { recursive: true });

    const diag = appendStageError({
      evidenceRoot: evidenceDir,
      stage: "readiness",
      message: "Readiness timed out waiting for localhost:4173",
    });
    const finalized = finalizeEvidenceManifest({
      evidenceRoot: evidenceDir,
      runId: "2002",
      attempt: 2,
      commitSha: VALID_HEAD_SHA,
      records: [],
      stageErrors: [diag],
    });

    const wrongRunId = await evaluateEvidence({
      evidenceDir,
      uploadSucceeded: true,
      artifactId: "777",
      expectedManifestSha256: finalized.manifestSha256,
      expectedRunId: "9999",
      expectedAttempt: 2,
      expectedHeadSha: VALID_HEAD_SHA,
    });
    assert.equal(wrongRunId.passed, false);
    assert.equal(wrongRunId.corruptEvidence, true);
    assert.equal(wrongRunId.failureCode, VERIFY_ERROR_CODES.E_WRONG_ARTIFACT_IDENTITY);

    const wrongAttempt = await evaluateEvidence({
      evidenceDir,
      uploadSucceeded: true,
      artifactId: "777",
      expectedManifestSha256: finalized.manifestSha256,
      expectedRunId: "2002",
      expectedAttempt: 1,
      expectedHeadSha: VALID_HEAD_SHA,
    });
    assert.equal(wrongAttempt.passed, false);
    assert.equal(wrongAttempt.corruptEvidence, true);
    assert.equal(wrongAttempt.failureCode, VERIFY_ERROR_CODES.E_WRONG_ARTIFACT_IDENTITY);

    const wrongHeadSha = await evaluateEvidence({
      evidenceDir,
      uploadSucceeded: true,
      artifactId: "777",
      expectedManifestSha256: finalized.manifestSha256,
      expectedRunId: "2002",
      expectedAttempt: 2,
      expectedHeadSha: "c".repeat(40),
    });
    assert.equal(wrongHeadSha.passed, false);
    assert.equal(wrongHeadSha.corruptEvidence, true);
    assert.equal(wrongHeadSha.failureCode, VERIFY_ERROR_CODES.E_WRONG_ARTIFACT_IDENTITY);

    // Optional recorded artifactId mismatch inside manifest
    const artDir = path.join(root, "artifact-id-mismatch");
    fs.mkdirSync(artDir, { recursive: true });
    const artManifestBytes = JSON.stringify({
      runId: "2002",
      attempt: 2,
      headSha: VALID_HEAD_SHA,
      artifactId: "111111",
      records: [],
    });
    fs.writeFileSync(path.join(artDir, "manifest.json"), artManifestBytes, "utf8");
    const wrongArtifactId = readAndVerifyManifest({
      evidenceDir: artDir,
      expectedManifestSha256: sha256Bytes(artManifestBytes),
      expectedRunId: "2002",
      expectedAttempt: 2,
      expectedHeadSha: VALID_HEAD_SHA,
      expectedArtifactId: "222222",
    });
    assert.equal(wrongArtifactId.ok, false);
    assert.equal(wrongArtifactId.failureCode, VERIFY_ERROR_CODES.E_WRONG_ARTIFACT_IDENTITY);

    // Matching identity with only stage-errors.log and zero URL records MUST fail closed
    const logOnlyRes = await evaluateEvidence({
      evidenceDir,
      uploadSucceeded: true,
      artifactId: "777",
      expectedManifestSha256: finalized.manifestSha256,
      expectedRunId: "2002",
      expectedAttempt: 2,
      expectedHeadSha: VALID_HEAD_SHA,
    });
    assert.equal(logOnlyRes.passed, false);
    assert.ok(logOnlyRes.stageErrors.some((e) => String(e.message).includes("Readiness timed out")));
  });
});

/**
 * Helper building a complete, digest-verified evidence directory with `recordUrlEvidence`
 * + `finalizeEvidenceManifest` for multi-URL evaluation tests.
 */
function buildCapturedEvidenceFixture(t, {
  runId = "3001",
  attempt = 1,
  commitSha = VALID_HEAD_SHA,
  urls,
  stageErrors = [],
} = {}) {
  const root = makeTempDir(t);
  const evidenceDir = path.join(root, "evidence");
  fs.mkdirSync(evidenceDir, { recursive: true });

  const records = urls.map((u) =>
    recordUrlEvidence({
      evidenceRoot: evidenceDir,
      runId,
      attempt,
      commitSha,
      timestamp: "2026-12-15T19:25:00.000Z",
      declaredUrl: u.declaredUrl,
      actualUrl: u.actualUrl ?? u.declaredUrl,
      renderedTextLength: 24,
      readinessStatus: u.readinessStatus ?? 200,
      readinessCondition: { url: u.declaredUrl, timeoutMs: 5000 },
      readinessPollOutcome: u.readinessPollOutcome ?? "ready",
      rawAxeReportBytes:
        u.rawAxeReportBytes !== undefined
          ? u.rawAxeReportBytes
          : JSON.stringify([{ url: u.actualUrl ?? u.declaredUrl, violations: u.violations ?? [] }]),
      rawLighthouseReportBytes:
        u.rawLighthouseReportBytes !== undefined
          ? u.rawLighthouseReportBytes
          : JSON.stringify({
              finalDisplayedUrl: u.actualUrl ?? u.declaredUrl,
              categories: { accessibility: { score: u.lighthouseScore ?? 0.98 } },
              ...(u.lighthouseRuntimeError ? { runtimeError: u.lighthouseRuntimeError } : {}),
            }),
      axeExitCode: u.axeExitCode ?? 0,
      lighthouseExitCode: u.lighthouseExitCode ?? 0,
      axeCliVersion: "4.10.2",
      axeCoreVersion: "4.10.2",
      lhciCliVersion: "0.15.1",
      browserName: "chromium",
      browserVersion: "131.0.6778.85",
      browserSha256: "b".repeat(64),
      driverVersion: "131.0.6778.85",
      driverSha256: "c".repeat(64),
      viewport: { width: 1280, height: 720 },
      emulation: { formFactor: "desktop" },
      startingState: "clean",
      toolError: u.toolError ?? false,
      toolErrorReason: u.toolErrorReason ?? null,
    }),
  );

  for (let i = 0; i < urls.length; i += 1) {
    if (urls[i].emptyRenderedApp === true) {
      records[i].emptyRenderedApp = true;
    }
    if (urls[i].domNodeCount !== undefined) {
      records[i].domNodeCount = urls[i].domNodeCount;
    }
    if (urls[i].renderedTextLength !== undefined) {
      records[i].renderedTextLength = urls[i].renderedTextLength;
    }
    if (urls[i].renderedHtml !== undefined) {
      records[i].renderedHtml = urls[i].renderedHtml;
    }
    if (urls[i].extraRecordFields) {
      Object.assign(records[i], urls[i].extraRecordFields);
    }
  }

  const finalized = finalizeEvidenceManifest({
    evidenceRoot: evidenceDir,
    runId,
    attempt,
    commitSha,
    timestamp: "2026-12-15T19:25:05.000Z",
    records,
    stageErrors,
  });

  return {
    root,
    evidenceDir,
    manifestSha256: finalized.manifestSha256,
    manifest: finalized.manifest,
    runId,
    attempt,
    commitSha,
  };
}

// --- Slice 3: Per-URL digest custody & fail-closed conditions (A11Y-10.3, A11Y-2.1, A11Y-2.2, A11Y-2.3, A11Y-10.4) ---

describe("A11Y-10.3 / A11Y-10.4 / A11Y-2.1 / A11Y-2.2 / A11Y-2.3: per-URL custody, fail-closed checks, and ordinary first PR", () => {
  it("A11Y-10.4 / A11Y-2.1 / A11Y-2.2 / A11Y-2.3: ordinary first PR passes against absolute thresholds with zero prior baseline and reports moderate/minor findings by ruleId and url", async (t) => {
    assert.equal(LIGHTHOUSE_MIN_SCORE, 0.95);
    const fx = buildCapturedEvidenceFixture(t, {
      urls: [
        {
          declaredUrl: "http://localhost:4173/",
          actualUrl: "http://127.0.0.1:45123/",
          lighthouseScore: 0.95,
          violations: [
            { id: "heading-order", impact: "moderate", nodes: [{ target: ["h3"] }, { target: ["h4"] }] },
            { id: "region", impact: "minor", nodes: [{ target: ["div.hero"] }] },
          ],
        },
        {
          declaredUrl: "http://localhost:4173/about",
          actualUrl: "http://127.0.0.1:45123/about",
          lighthouseScore: 0.99,
          violations: [
            { id: "landmark-one-main", impact: "moderate", nodes: [{ target: ["body"] }] },
          ],
        },
      ],
    });

    const res = await evaluateEvidence({
      evidenceDir: fx.evidenceDir,
      uploadSucceeded: true,
      artifactId: "123456",
      expectedManifestSha256: fx.manifestSha256,
      expectedRunId: fx.runId,
      expectedAttempt: fx.attempt,
      expectedHeadSha: fx.commitSha,
      expectedUrls: ["http://localhost:4173/", "http://localhost:4173/about"],
      repository: "KyPython/visit-taniti",
      ephemeralPort: 45123,
    });

    assert.equal(res.ok, true);
    assert.equal(res.passed, true);
    assert.equal(res.verdict, "pass");
    assert.equal(res.corruptEvidence, false);
    assert.equal(res.axePassed, true);
    assert.equal(res.lighthousePassed, true);
    assert.equal(res.remainingBlocking.length, 0);
    assert.equal(res.moderateMinor.length, 3);
    assert.equal(res.urlResults.length, 2);

    // Moderate/minor reported by ruleId and canonical URL without blocking
    assert.ok(res.moderateMinor.some((m) => m.rule === "heading-order" && m.url === "http://localhost:4173/"));
    assert.ok(res.moderateMinor.some((m) => m.rule === "region" && m.url === "http://localhost:4173/"));
    assert.ok(res.moderateMinor.some((m) => m.rule === "landmark-one-main" && m.url === "http://localhost:4173/about"));

    assert.match(res.summaryMarkdown, /Verdict:\s*\*\*PASS\*\*/);
    assert.match(res.summaryMarkdown, /heading-order/);
    assert.match(res.summaryMarkdown, /landmark-one-main/);
    assert.ok(res.annotations.some((a) => a.includes("rule=heading-order") && a.includes("url=http://localhost:4173/")));
    assert.ok(res.annotations.some((a) => a.includes("rule=landmark-one-main") && a.includes("url=http://localhost:4173/about")));
  });

  it("A11Y-2.2: blocks on unwaived critical or serious WCAG 2.2 Level A violations including label-content-name-mismatch (SC 2.5.3)", async (t) => {
    const fx = buildCapturedEvidenceFixture(t, {
      urls: [
        {
          declaredUrl: "http://localhost:4173/",
          actualUrl: "http://127.0.0.1:45123/",
          lighthouseScore: 1.0,
          violations: [
            { id: "label-content-name-mismatch", impact: "serious", nodes: [{ target: ["button"] }] },
          ],
        },
      ],
    });

    const res = await evaluateEvidence({
      evidenceDir: fx.evidenceDir,
      uploadSucceeded: true,
      artifactId: "123457",
      expectedManifestSha256: fx.manifestSha256,
      expectedRunId: fx.runId,
      expectedAttempt: fx.attempt,
      expectedHeadSha: fx.commitSha,
      expectedUrls: ["http://localhost:4173/"],
      repository: "KyPython/visit-taniti",
      ephemeralPort: 45123,
    });

    assert.equal(res.passed, false);
    assert.equal(res.axePassed, false);
    assert.equal(res.lighthousePassed, true);
    assert.equal(res.corruptEvidence, false);
    assert.equal(res.failureCode, VERIFY_ERROR_CODES.E_AXE_VIOLATIONS);
    assert.equal(res.remainingBlocking.length, 1);
    assert.equal(res.remainingBlocking[0].rule, "label-content-name-mismatch");
  });

  it("A11Y-10.3: verifies raw report SHA-256 BEFORE parsing JSON and rejects missing expected URLs, missing files, and symlink escapes", async (t) => {
    const fx = buildCapturedEvidenceFixture(t, {
      urls: [{ declaredUrl: "http://localhost:4173/" }],
    });

    // Missing expected URL (/checkout missing from manifest)
    const missingUrlRes = await evaluateEvidence({
      evidenceDir: fx.evidenceDir,
      uploadSucceeded: true,
      artifactId: "123458",
      expectedManifestSha256: fx.manifestSha256,
      expectedRunId: fx.runId,
      expectedAttempt: fx.attempt,
      expectedHeadSha: fx.commitSha,
      expectedUrls: ["http://localhost:4173/", "http://localhost:4173/checkout"],
    });
    assert.equal(missingUrlRes.passed, false);
    assert.equal(missingUrlRes.corruptEvidence, true);
    assert.equal(missingUrlRes.failureCode, VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE);

    // Tamper axe-report.json with invalid JSON bytes without updating manifest -> MUST fail digest BEFORE JSON.parse
    const axeAbs = path.join(fx.evidenceDir, fx.manifest.records[0].rawAxeReportPath);
    fs.writeFileSync(axeAbs, "<<<not-json>>>", "utf8");
    const tamperedAxeRes = await evaluateEvidence({
      evidenceDir: fx.evidenceDir,
      uploadSucceeded: true,
      artifactId: "123458",
      expectedManifestSha256: fx.manifestSha256,
      expectedRunId: fx.runId,
      expectedAttempt: fx.attempt,
      expectedHeadSha: fx.commitSha,
      expectedUrls: ["http://localhost:4173/"],
    });
    assert.equal(tamperedAxeRes.passed, false);
    assert.equal(tamperedAxeRes.corruptEvidence, true);
    assert.equal(tamperedAxeRes.failureCode, VERIFY_ERROR_CODES.E_REPORT_DIGEST_MISMATCH);
    assert.doesNotMatch(tamperedAxeRes.errors.join(" "), /SyntaxError|JSON/i);

    // Replace rawLighthouseReportPath with symlink pointing outside evidenceDir (even with matching sha256 in manifest)
    const fxSym = buildCapturedEvidenceFixture(t, {
      urls: [{ declaredUrl: "http://localhost:4173/" }],
    });
    const decoy = path.join(fxSym.root, "decoy-lhr.json");
    const lhAbs = path.join(fxSym.evidenceDir, fxSym.manifest.records[0].rawLighthouseReportPath);
    fs.copyFileSync(lhAbs, decoy);
    fs.rmSync(lhAbs);
    fs.symlinkSync(decoy, lhAbs);
    const symRes = await evaluateEvidence({
      evidenceDir: fxSym.evidenceDir,
      uploadSucceeded: true,
      artifactId: "123459",
      expectedManifestSha256: fxSym.manifestSha256,
      expectedRunId: fxSym.runId,
      expectedAttempt: fxSym.attempt,
      expectedHeadSha: fxSym.commitSha,
      expectedUrls: ["http://localhost:4173/"],
    });
    assert.equal(symRes.passed, false);
    assert.equal(symRes.corruptEvidence, true);
    assert.equal(symRes.failureCode, VERIFY_ERROR_CODES.E_SYMLINK_ESCAPE);
  });

  it("A11Y-10.3: digest-verified reports must identify the post-redirect page", async (t) => {
    const declaredUrl = "http://localhost:4173/start";
    const actualUrl = "http://127.0.0.1:45123/end?q=1#section";
    const other = "http://127.0.0.1:45123/other?private=do-not-print";
    const axe = { url: actualUrl, violations: [] };
    const lighthouse = { categories: { accessibility: { score: 1 } } };
    for (const [name, fields, valid = false] of [
      ["matching runs and legacy finalUrl", {
        rawAxeReportBytes: JSON.stringify([axe, axe]),
        rawLighthouseReportBytes: JSON.stringify({ ...lighthouse, finalUrl: actualUrl }),
      }, true],
      ["missing recorded destination", { extraRecordFields: { actualUrl: null } }],
      ["missing axe URL", { rawAxeReportBytes: JSON.stringify({ violations: [] }) }],
      ["different supplemental run", { rawAxeReportBytes: JSON.stringify([axe, { ...axe, url: other }]) }],
      ["axe scan of the declared URL before redirect", { rawAxeReportBytes: JSON.stringify({ ...axe, url: declaredUrl }) }],
      ["finding cannot change its waiver URL", { violations: [{ id: "region", impact: "minor", url: other }] }],
      ["finding cannot override actualUrl", { violations: [{ id: "region", impact: "minor", actualUrl: other }] }],
      ["missing final page", { rawLighthouseReportBytes: JSON.stringify({ ...lighthouse, requestedUrl: actualUrl }) }],
      ["different final page", { rawLighthouseReportBytes: JSON.stringify({ ...lighthouse, finalUrl: other }) }],
      ["displayed URL takes precedence", {
        rawLighthouseReportBytes: JSON.stringify({ ...lighthouse, finalDisplayedUrl: other, finalUrl: actualUrl }),
      }],
    ]) {
      await t.test(name, async (child) => {
        const fx = buildCapturedEvidenceFixture(child, { urls: [{ declaredUrl, actualUrl, ...fields }] });
        const result = await evaluateEvidence({
          evidenceDir: fx.evidenceDir, uploadSucceeded: true, artifactId: "90001",
          expectedManifestSha256: fx.manifestSha256, expectedRunId: fx.runId,
          expectedAttempt: fx.attempt, expectedHeadSha: fx.commitSha, expectedUrls: [declaredUrl],
        });
        assert.equal(result.passed, valid);
        assert.equal(result.corruptEvidence, !valid);
        if (!valid) assert.equal(result.failureCode, VERIFY_ERROR_CODES.E_CORRUPT_REPORT);
        assert.doesNotMatch(result.summaryMarkdown, /do-not-print/);
      });
    }
  });

  it("A11Y-10.3: fails closed on HTTP >= 400, empty rendered app, toolError, non-zero exit codes, corrupt axe JSON, Lighthouse runtimeError, and missing/null/invalid Lighthouse scores without 0 coercion", async (t) => {
    const cases = [
      {
        name: "HTTP 404",
        url: { declaredUrl: "http://localhost:4173/", readinessStatus: 404 },
        expectedCode: VERIFY_ERROR_CODES.E_HTTP_ERROR,
      },
      {
        name: "HTTP 500",
        url: { declaredUrl: "http://localhost:4173/", readinessStatus: 500, toolError: true, toolErrorReason: "HTTP 500" },
        expectedCode: VERIFY_ERROR_CODES.E_HTTP_ERROR,
      },
      {
        name: "emptyRenderedApp flag",
        url: { declaredUrl: "http://localhost:4173/", emptyRenderedApp: true },
        expectedCode: VERIFY_ERROR_CODES.E_EMPTY_RENDERED_APP,
      },
      {
        name: "rendered body measured empty by the scanner",
        url: { declaredUrl: "http://localhost:4173/", renderedTextLength: 0 },
        expectedCode: VERIFY_ERROR_CODES.E_EMPTY_RENDERED_APP,
      },
      {
        name: "a string cannot establish visible non-text content",
        url: { declaredUrl: "http://localhost:4173/", renderedTextLength: 0, extraRecordFields: { hasVisibleNonText: "true" } },
        expectedCode: VERIFY_ERROR_CODES.E_EMPTY_RENDERED_APP,
      },
      {
        name: "visible non-text content cannot override an explicit empty-app sentinel",
        url: { declaredUrl: "http://localhost:4173/", renderedTextLength: 0, emptyRenderedApp: true, extraRecordFields: { hasVisibleNonText: true } },
        expectedCode: VERIFY_ERROR_CODES.E_EMPTY_RENDERED_APP,
      },
      ...[undefined, null, "24", -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((renderedTextLength) => ({
        name: `missing or invalid rendered text length ${String(renderedTextLength)}`,
        url: { declaredUrl: "http://localhost:4173/", extraRecordFields: { renderedTextLength } },
        expectedCode: VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE,
      })),
      {
        name: "empty DOM nodeCount sentinel",
        url: { declaredUrl: "http://localhost:4173/", domNodeCount: 0 },
        expectedCode: VERIFY_ERROR_CODES.E_EMPTY_RENDERED_APP,
      },
      {
        name: "empty renderedHtml shell with <title>",
        url: {
          declaredUrl: "http://localhost:4173/",
          renderedHtml: "<html><head><title>My SPA</title></head><body><div id='root'></div></body></html>",
        },
        expectedCode: VERIFY_ERROR_CODES.E_EMPTY_RENDERED_APP,
      },
      {
        name: "script and style content with whitespace before the end tag close",
        url: {
          declaredUrl: "http://localhost:4173/",
          renderedHtml: "<body><script>if (a < b) run()</ScRiPt ><style>body{}</style\n><div></div></body>",
        },
        expectedCode: VERIFY_ERROR_CODES.E_EMPTY_RENDERED_APP,
      },
      {
        name: "missing HTTP readiness status on non-toolError record",
        url: {
          declaredUrl: "http://localhost:4173/",
          extraRecordFields: { readinessStatus: null, actualStatus: undefined, httpStatus: undefined },
        },
        expectedCode: VERIFY_ERROR_CODES.E_HTTP_ERROR,
      },
      {
        name: "empty renderedHtml shell sentinel",
        url: { declaredUrl: "http://localhost:4173/", renderedHtml: "<html><body><div id='root'></div></body></html>" },
        expectedCode: VERIFY_ERROR_CODES.E_EMPTY_RENDERED_APP,
      },
      {
        name: "axe non-zero exit code",
        url: { declaredUrl: "http://localhost:4173/", axeExitCode: 2 },
        expectedCode: VERIFY_ERROR_CODES.E_SCANNER_FAILURE,
      },
      {
        name: "lighthouse non-zero exit code",
        url: { declaredUrl: "http://localhost:4173/", lighthouseExitCode: 1 },
        expectedCode: VERIFY_ERROR_CODES.E_SCANNER_FAILURE,
      },
      {
        name: "non-plain-object raw axe JSON",
        url: { declaredUrl: "http://localhost:4173/", rawAxeReportBytes: JSON.stringify("corrupt") },
        expectedCode: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
      },
      {
        name: "corrupt non-array violations in raw axe JSON",
        url: { declaredUrl: "http://localhost:4173/", rawAxeReportBytes: JSON.stringify([{ violations: "none" }]) },
        expectedCode: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
      },
      {
        name: "empty axe array",
        url: { declaredUrl: "http://localhost:4173/", rawAxeReportBytes: JSON.stringify([]) },
        expectedCode: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
      },
      {
        name: "missing violations key in raw axe JSON",
        url: { declaredUrl: "http://localhost:4173/", rawAxeReportBytes: JSON.stringify({ url: "http://localhost:4173/" }) },
        expectedCode: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
      },
      {
        name: "readiness timeout poll outcome",
        url: { declaredUrl: "http://localhost:4173/", readinessPollOutcome: "timeout" },
        expectedCode: VERIFY_ERROR_CODES.E_SCANNER_FAILURE,
      },
      {
        name: "Lighthouse runtimeError even with 0.99 score",
        url: {
          declaredUrl: "http://localhost:4173/",
          lighthouseScore: 0.99,
          lighthouseRuntimeError: { code: "NO_FCP", message: "No paint" },
        },
        expectedCode: VERIFY_ERROR_CODES.E_LIGHTHOUSE_RUNTIME_ERROR,
      },
      {
        name: "Lighthouse null score (never coerced to 0)",
        url: {
          declaredUrl: "http://localhost:4173/",
          rawLighthouseReportBytes: JSON.stringify({ categories: { accessibility: { score: null } } }),
        },
        expectedCode: VERIFY_ERROR_CODES.E_LIGHTHOUSE_INVALID_SCORE,
        assertScoreNull: true,
      },
      {
        name: "Lighthouse missing score",
        url: {
          declaredUrl: "http://localhost:4173/",
          rawLighthouseReportBytes: JSON.stringify({ categories: { accessibility: {} } }),
        },
        expectedCode: VERIFY_ERROR_CODES.E_LIGHTHOUSE_INVALID_SCORE,
        assertScoreNull: true,
      },
      {
        name: "Lighthouse non-numeric string score",
        url: {
          declaredUrl: "http://localhost:4173/",
          rawLighthouseReportBytes: JSON.stringify({ categories: { accessibility: { score: "0.99" } } }),
        },
        expectedCode: VERIFY_ERROR_CODES.E_LIGHTHOUSE_INVALID_SCORE,
        assertScoreNull: true,
      },
      {
        name: "Lighthouse out-of-range score > 1",
        url: {
          declaredUrl: "http://localhost:4173/",
          rawLighthouseReportBytes: JSON.stringify({ categories: { accessibility: { score: 1.05 } } }),
        },
        expectedCode: VERIFY_ERROR_CODES.E_LIGHTHOUSE_INVALID_SCORE,
        assertScoreNull: true,
      },
    ];

    for (const tc of cases) {
      const fx = buildCapturedEvidenceFixture(t, { urls: [tc.url] });
      const res = await evaluateEvidence({
        evidenceDir: fx.evidenceDir,
        uploadSucceeded: true,
        artifactId: "90001",
        expectedManifestSha256: fx.manifestSha256,
        expectedRunId: fx.runId,
        expectedAttempt: fx.attempt,
        expectedHeadSha: fx.commitSha,
        expectedUrls: ["http://localhost:4173/"],
      });
      assert.equal(res.passed, false, `${tc.name} must fail closed`);
      assert.equal(res.failureCode, tc.expectedCode, `${tc.name}: expected ${tc.expectedCode}, got ${res.failureCode}`);
      if (tc.assertScoreNull) {
        assert.equal(res.urlResults[0]?.lighthouse?.score, null, `${tc.name}: score must remain null, not 0`);
        assert.doesNotMatch(res.summaryMarkdown, /\b0 \(min 0\.95\)/);
      }
    }
  });
});

function gitRun(cwd, args) {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createTempRepoWithOrigin(t, initialFiles = {}) {
  const root = makeTempDir(t, "a11y-eval-git-");
  const remoteDir = path.join(root, "origin.git");
  const seedDir = path.join(root, "seed");
  const cloneDir = path.join(root, "clone");

  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(seedDir, { recursive: true });
  gitRun(remoteDir, ["init", "--bare", "--initial-branch=main"]);

  gitRun(seedDir, ["init", "-b", "main"]);
  gitRun(seedDir, ["config", "user.name", "Test"]);
  gitRun(seedDir, ["config", "user.email", "test@example.com"]);
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = path.join(seedDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  gitRun(seedDir, ["add", "."]);
  gitRun(seedDir, ["commit", "-m", "chore: initial base"]);
  gitRun(seedDir, ["remote", "add", "origin", remoteDir]);
  gitRun(seedDir, ["push", "-u", "origin", "main"]);

  gitRun(root, ["clone", remoteDir, cloneDir]);
  gitRun(cloneDir, ["config", "user.name", "Test"]);
  gitRun(cloneDir, ["config", "user.email", "test@example.com"]);

  return { root, remoteDir, cloneDir };
}

// --- Slice 4: Base-only waivers, loopback port normalization, and independent Lighthouse 0.95 (A11Y-2.1, A11Y-2.2, A11Y-2.3, A11Y-10.3) ---

describe("A11Y-2.1 / A11Y-2.2 / A11Y-2.3 / A11Y-10.3: base-branch waivers, port normalization, and independent Lighthouse 0.95", () => {
  it("A11Y-2.2 / A11Y-2.3: loads base waivers exclusively from origin/<base_ref>, normalizes ephemeral loopback ports, and enforces Lighthouse >= 0.95 independently even when axe is waived", async (t) => {
    const baseExemptYaml = `
exemptions:
  - repository: "KyPython/visit-taniti"
    url: "http://localhost:4173/legacy?tab=1#/view"
    rule: "color-contrast"
    reason: "Legacy widget redesign tracked in #412"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2027-03-01"
`;
    const { cloneDir } = createTempRepoWithOrigin(t, {
      ".a11y.yml": "ui: true\nbuild: npm run build\npreview: npm run preview\nurls:\n  - http://localhost:4173/\n  - http://localhost:4173/legacy?tab=1#/view\n",
      ".a11y-exempt.yml": baseExemptYaml,
    });

    // PR attempts to introduce a new waiver on head for /new-bug
    const prExemptYaml =
      baseExemptYaml +
      `  - repository: "KyPython/visit-taniti"
    url: "http://localhost:4173/new-bug"
    rule: "button-name"
    reason: "Self-waiver on PR branch"
    approver: "KyPython"
    created: "2026-12-15"
    expires: "2027-03-01"
`;
    fs.writeFileSync(path.join(cloneDir, ".a11y-exempt.yml"), prExemptYaml, "utf8");
    gitRun(cloneDir, ["add", ".a11y-exempt.yml"]);
    gitRun(cloneDir, ["commit", "-m", "feat: attempt self-waiver"]);

    const now = new Date("2026-12-15T12:00:00Z");

    // Case 1: PR-head waiver must NOT suppress critical violation on /new-bug
    const fxPrWaiver = buildCapturedEvidenceFixture(t, {
      urls: [
        {
          declaredUrl: "http://localhost:4173/legacy?tab=1#/view",
          actualUrl: "http://127.0.0.1:56123/legacy?tab=1#/view",
          lighthouseScore: 0.97,
          violations: [{ id: "color-contrast", impact: "serious", nodes: [{ target: [".old"] }] }],
        },
        {
          declaredUrl: "http://localhost:4173/new-bug",
          actualUrl: "http://127.0.0.1:56123/new-bug",
          lighthouseScore: 0.98,
          violations: [{ id: "button-name", impact: "critical", nodes: [{ target: ["button"] }] }],
        },
      ],
    });

    const prWaiverBlocked = await evaluateEvidence({
      evidenceDir: fxPrWaiver.evidenceDir,
      uploadSucceeded: true,
      artifactId: "5001",
      expectedManifestSha256: fxPrWaiver.manifestSha256,
      expectedRunId: fxPrWaiver.runId,
      expectedAttempt: fxPrWaiver.attempt,
      expectedHeadSha: fxPrWaiver.commitSha,
      expectedUrls: ["http://localhost:4173/legacy?tab=1#/view", "http://localhost:4173/new-bug"],
      repository: "KyPython/visit-taniti",
      repoDir: cloneDir,
      baseRef: "main",
      headRef: "HEAD",
      ephemeralPort: 56123,
      now,
    });
    assert.equal(prWaiverBlocked.passed, false);
    assert.equal(prWaiverBlocked.axePassed, false);
    assert.equal(prWaiverBlocked.lighthousePassed, true);
    assert.equal(prWaiverBlocked.appliedWaivers.length, 1);
    assert.equal(prWaiverBlocked.remainingBlocking.length, 1);
    assert.equal(prWaiverBlocked.remainingBlocking[0].rule, "button-name");
    assert.equal(prWaiverBlocked.exemptFileChanged, true);
    assert.equal(prWaiverBlocked.requiresOwnerApproval, true);

    // Case 2: Base waiver covers axe on /legacy, but Lighthouse 0.93 MUST independently block & be reported
    const fxLhFail = buildCapturedEvidenceFixture(t, {
      urls: [
        {
          declaredUrl: "http://localhost:4173/legacy?tab=1#/view",
          actualUrl: "http://127.0.0.1:56123/legacy?tab=1#/view",
          lighthouseScore: 0.93,
          violations: [{ id: "color-contrast", impact: "serious", nodes: [{ target: [".old"] }] }],
        },
        {
          declaredUrl: "http://localhost:4173/",
          actualUrl: "http://127.0.0.1:56123/",
          lighthouseScore: 0.99,
          violations: [],
        },
      ],
    });

    const lhBlocked = await evaluateEvidence({
      evidenceDir: fxLhFail.evidenceDir,
      uploadSucceeded: true,
      artifactId: "5002",
      expectedManifestSha256: fxLhFail.manifestSha256,
      expectedRunId: fxLhFail.runId,
      expectedAttempt: fxLhFail.attempt,
      expectedHeadSha: fxLhFail.commitSha,
      expectedUrls: ["http://localhost:4173/legacy?tab=1#/view", "http://localhost:4173/"],
      repository: "KyPython/visit-taniti",
      repoDir: cloneDir,
      baseRef: "main",
      headRef: "HEAD",
      ephemeralPort: 56123,
      now,
    });
    assert.equal(lhBlocked.passed, false);
    assert.equal(lhBlocked.axePassed, true);
    assert.equal(lhBlocked.lighthousePassed, false);
    assert.equal(lhBlocked.failureCode, VERIFY_ERROR_CODES.E_LIGHTHOUSE_THRESHOLD);
    assert.equal(lhBlocked.appliedWaivers.length, 1);
    assert.equal(lhBlocked.urlResults[0].lighthouse.score, 0.93);
    assert.equal(lhBlocked.urlResults[0].lighthouse.passed, false);
    assert.match(lhBlocked.summaryMarkdown, /0\.93 \(min 0\.95\)/);
    assert.match(lhBlocked.summaryMarkdown, /color-contrast/);

    // Case 3: Base waiver + Lighthouse >= 0.95 on all URLs -> passes
    const fxClean = buildCapturedEvidenceFixture(t, {
      urls: [
        {
          declaredUrl: "http://localhost:4173/legacy?tab=1#/view",
          actualUrl: "http://127.0.0.1:56123/legacy?tab=1#/view",
          lighthouseScore: 0.96,
          renderedHtml: "<body><script>mount()</script ><main>Application ready</main></body>",
          violations: [{ id: "color-contrast", impact: "serious", nodes: [{ target: [".old"] }] }],
        },
        {
          declaredUrl: "http://localhost:4173/",
          actualUrl: "http://127.0.0.1:56123/",
          lighthouseScore: 0.95,
          violations: [],
        },
      ],
    });
    const cleanPass = await evaluateEvidence({
      evidenceDir: fxClean.evidenceDir,
      uploadSucceeded: true,
      artifactId: "5003",
      expectedManifestSha256: fxClean.manifestSha256,
      expectedRunId: fxClean.runId,
      expectedAttempt: fxClean.attempt,
      expectedHeadSha: fxClean.commitSha,
      expectedUrls: ["http://localhost:4173/legacy?tab=1#/view", "http://localhost:4173/"],
      repository: "KyPython/visit-taniti",
      repoDir: cloneDir,
      baseRef: "main",
      headRef: "HEAD",
      ephemeralPort: 56123,
      now,
    });
    assert.equal(cleanPass.passed, true);
    assert.equal(cleanPass.axePassed, true);
    assert.equal(cleanPass.lighthousePassed, true);
    assert.equal(cleanPass.appliedWaivers.length, 1);
    assert.match(cleanPass.summaryMarkdown, /Verdict:\s*\*\*PASS\*\*/);
    assert.match(cleanPass.summaryMarkdown, /color-contrast/);

    // Matching a waived rule must not hide a malformed finding on the same URL.
    const declaredUrl = "http://localhost:4173/legacy?tab=1#/view";
    const mixed = buildCapturedEvidenceFixture(t, {
      urls: [{
        declaredUrl,
        actualUrl: "http://127.0.0.1:56123/legacy?tab=1#/view",
        lighthouseScore: 0.98,
        violations: [
          { id: "color-contrast", impact: "serious", nodes: [] },
          { id: "color-contrast", impact: null, nodes: [] },
        ],
      }],
    });
    const mixedResult = await evaluateEvidence({
      evidenceDir: mixed.evidenceDir,
      uploadSucceeded: true,
      artifactId: "5004",
      expectedManifestSha256: mixed.manifestSha256,
      expectedRunId: mixed.runId,
      expectedAttempt: mixed.attempt,
      expectedHeadSha: mixed.commitSha,
      expectedUrls: [declaredUrl],
      repository: "KyPython/visit-taniti",
      repoDir: cloneDir,
      baseRef: "main",
      headRef: "HEAD",
      ephemeralPort: 56123,
      now,
    });
    assert.equal(mixedResult.passed, false);
    assert.equal(mixedResult.appliedWaivers.length, 1);
    assert.equal(mixedResult.remainingBlocking.length, 1);
    assert.equal(mixedResult.urlResults[0].passed, false);
    assert.equal(mixedResult.urlResults[0].axe.waivedCount, 1);
    assert.equal(mixedResult.urlResults[0].axe.critical, 1);
  });

  it("A11Y-10.3: rejects symlinked subdirectory escapes inside evidenceDir and toolError=true records even with HTTP 200", async (t) => {
    const fx = buildCapturedEvidenceFixture(t, {
      urls: [{ declaredUrl: "http://localhost:4173/", readinessStatus: 200, toolError: true, toolErrorReason: "axe worker crashed" }],
    });
    const toolErrRes = await evaluateEvidence({
      evidenceDir: fx.evidenceDir,
      uploadSucceeded: true,
      artifactId: "6001",
      expectedManifestSha256: fx.manifestSha256,
      expectedRunId: fx.runId,
      expectedAttempt: fx.attempt,
      expectedHeadSha: fx.commitSha,
      expectedUrls: ["http://localhost:4173/"],
    });
    assert.equal(toolErrRes.passed, false);
    assert.equal(toolErrRes.failureCode, VERIFY_ERROR_CODES.E_SCANNER_FAILURE);

    // Symlink intermediate <url-slug> directory escape inside evidenceDir
    const fxDirSym = buildCapturedEvidenceFixture(t, {
      urls: [{ declaredUrl: "http://localhost:4173/" }],
    });
    const slugSeg = fxDirSym.manifest.records[0].rawAxeReportPath.split("/")[0];
    const slugAbs = path.join(fxDirSym.evidenceDir, slugSeg);
    const externalSlug = path.join(fxDirSym.root, "external-slug");
    fs.renameSync(slugAbs, externalSlug);
    fs.symlinkSync(externalSlug, slugAbs);

    const dirSymRes = await evaluateEvidence({
      evidenceDir: fxDirSym.evidenceDir,
      uploadSucceeded: true,
      artifactId: "6002",
      expectedManifestSha256: fxDirSym.manifestSha256,
      expectedRunId: fxDirSym.runId,
      expectedAttempt: fxDirSym.attempt,
      expectedHeadSha: fxDirSym.commitSha,
      expectedUrls: ["http://localhost:4173/"],
    });
    assert.equal(dirSymRes.passed, false);
    assert.equal(dirSymRes.corruptEvidence, true);
    assert.equal(dirSymRes.failureCode, VERIFY_ERROR_CODES.E_SYMLINK_ESCAPE);

    // Expired base waiver on origin/main MUST fail closed (E_WAIVER_INVALID)
    const { cloneDir: expiredRepo } = createTempRepoWithOrigin(t, {
      ".a11y-exempt.yml": `
exemptions:
  - repository: "KyPython/visit-taniti"
    url: "http://localhost:4173/"
    rule: "color-contrast"
    reason: "Expired base waiver"
    approver: "KyPython"
    created: "2026-01-01"
    expires: "2026-06-01"
`,
    });
    const fxExpiredBase = buildCapturedEvidenceFixture(t, {
      urls: [{ declaredUrl: "http://localhost:4173/", lighthouseScore: 0.99, violations: [] }],
    });
    const expiredBaseRes = await evaluateEvidence({
      evidenceDir: fxExpiredBase.evidenceDir,
      uploadSucceeded: true,
      artifactId: "6003",
      expectedManifestSha256: fxExpiredBase.manifestSha256,
      expectedRunId: fxExpiredBase.runId,
      expectedAttempt: fxExpiredBase.attempt,
      expectedHeadSha: fxExpiredBase.commitSha,
      expectedUrls: ["http://localhost:4173/"],
      repository: "KyPython/visit-taniti",
      repoDir: expiredRepo,
      baseRef: "main",
      now: new Date("2026-12-15T12:00:00Z"),
    });
    assert.equal(expiredBaseRes.passed, false);
    assert.equal(expiredBaseRes.waiverValidationOk, false);
    assert.equal(expiredBaseRes.failureCode, VERIFY_ERROR_CODES.E_WAIVER_INVALID);

    // stageErrorsLogPath declared without valid 64-hex stageErrorsLogSha256 MUST fail closed
    const logRoot = makeTempDir(t);
    const missingLogShaDir = path.join(logRoot, "missing-log-sha");
    fs.mkdirSync(missingLogShaDir, { recursive: true });
    fs.writeFileSync(path.join(missingLogShaDir, "stage-errors.log"), "build failed\n", "utf8");
    const badManifestBytes = JSON.stringify({
      runId: "6004",
      attempt: 1,
      headSha: VALID_HEAD_SHA,
      stageErrorsLogPath: "stage-errors.log",
      stageErrorsLogSha256: null,
      records: [],
    });
    fs.writeFileSync(path.join(missingLogShaDir, "manifest.json"), badManifestBytes, "utf8");
    const missingLogShaRes = readAndVerifyManifest({
      evidenceDir: missingLogShaDir,
      expectedManifestSha256: sha256Bytes(badManifestBytes),
      expectedRunId: "6004",
      expectedAttempt: 1,
      expectedHeadSha: VALID_HEAD_SHA,
    });
    assert.equal(missingLogShaRes.ok, false);
    assert.equal(missingLogShaRes.corruptEvidence, true);
  });

  it("A11Y-2.2 / A11Y-2.3: accepts pre-validated loadBaseWaivers() result, validateWaivers() result, and raw waiver array via opts.waivers", async (t) => {
    const baseExemptYaml = `
exemptions:
  - repository: "KyPython/visit-taniti"
    url: "http://localhost:4173/legacy"
    rule: "color-contrast"
    reason: "Scheduled redesign"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2027-03-01"
`;
    const { cloneDir } = createTempRepoWithOrigin(t, {
      ".a11y-exempt.yml": baseExemptYaml,
    });
    const now = new Date("2026-12-15T12:00:00Z");
    const fx = buildCapturedEvidenceFixture(t, {
      urls: [
        {
          declaredUrl: "http://localhost:4173/legacy",
          actualUrl: "http://127.0.0.1:56123/legacy",
          lighthouseScore: 0.97,
          violations: [{ id: "color-contrast", impact: "serious", nodes: [{ target: [".old"] }] }],
        },
      ],
    });

    const fromLoadBase = loadBaseWaivers({ repoDir: cloneDir, baseRef: "main", now });
    const fromValidate = validateWaivers(baseExemptYaml, { now });
    const rawArray = [
      {
        repository: "KyPython/visit-taniti",
        url: "http://localhost:4173/legacy",
        rule: "color-contrast",
        reason: "Scheduled redesign",
        approver: "KyPython",
        created: "2026-12-01",
        expires: "2027-03-01",
      },
    ];

    for (const waiversInput of [fromLoadBase, fromValidate, rawArray]) {
      const res = await evaluateEvidence({
        evidenceDir: fx.evidenceDir,
        uploadSucceeded: true,
        artifactId: "6005",
        expectedManifestSha256: fx.manifestSha256,
        expectedRunId: fx.runId,
        expectedAttempt: fx.attempt,
        expectedHeadSha: fx.commitSha,
        expectedUrls: ["http://localhost:4173/legacy"],
        repository: "KyPython/visit-taniti",
        ephemeralPort: 56123,
        waivers: waiversInput,
        now,
      });
      assert.equal(res.passed, true);
      assert.equal(res.axePassed, true);
      assert.equal(res.appliedWaivers.length, 1);
      assert.equal(res.waiverValidationOk, true);
    }
  });
});

// --- Slice 5: Final level-a stage gate aggregator & summary ordering (A11Y-10.3, A11Y-1.10) ---

describe("A11Y-10.3 / A11Y-1.10: evaluateStageGate final level-a fail-closed aggregator", () => {
  it("A11Y-10.3 / A11Y-1.10: fails closed when classify, capture, upload, checkout, or evaluate failed or evaluate was skipped after failure", () => {
    const captureFailedSkippedEval = evaluateStageGate({
      mode: "ui:true",
      classifyResult: "success",
      captureResult: "failure",
      uploadSucceeded: false,
      evaluateResult: "skipped",
      stageErrors: [{ stage: "capture", message: "Container preview exited 1" }],
      artifact: { artifactName: "a11y-evidence-10-1", runId: "10", runAttempt: "1" },
    });
    assert.equal(captureFailedSkippedEval.ok, false);
    assert.equal(captureFailedSkippedEval.passed, false);
    assert.equal(captureFailedSkippedEval.verdict, "fail");
    assert.equal(captureFailedSkippedEval.failureCode, VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);
    assert.match(captureFailedSkippedEval.summaryMarkdown, /Verdict:\s*\*\*FAIL\*\*/);
    assert.match(captureFailedSkippedEval.summaryMarkdown, /Container preview exited 1/);
    assert.match(captureFailedSkippedEval.summaryMarkdown, /## 1\. Verdict and completeness/);
    assert.match(captureFailedSkippedEval.summaryMarkdown, /## 5\. Artifact reference/);

    const uploadFailedSkippedEval = evaluateStageGate({
      mode: "ui:true",
      classifyResult: "success",
      captureResult: "success",
      uploadSucceeded: false,
      evaluateResult: "skipped",
      stageErrors: [{ stage: "upload", message: "Artifact upload timed out" }],
    });
    assert.equal(uploadFailedSkippedEval.passed, false);
    assert.match(uploadFailedSkippedEval.summaryMarkdown, /Artifact upload timed out/);

    const unexpectedSkippedEval = evaluateStageGate({
      mode: "ui:true",
      classifyResult: "success",
      captureResult: "success",
      uploadSucceeded: true,
      evaluateResult: "skipped",
    });
    assert.equal(unexpectedSkippedEval.passed, false);

    const checkoutFailedGate = evaluateStageGate({
      mode: "ui:true",
      classifyResult: "success",
      captureResult: "success",
      uploadSucceeded: true,
      governanceCheckoutSucceeded: false,
      evaluateResult: "failure",
    });
    assert.equal(checkoutFailedGate.passed, false);
    assert.equal(checkoutFailedGate.failureCode, VERIFY_ERROR_CODES.E_CHECKOUT_FAILED);

    // Non-true string checkout & contradictory uploadSucceeded:true + uploadResult:"failure" MUST fail closed
    const badCheckoutStr = evaluateStageGate({
      mode: "ui:true",
      classifyResult: "success",
      captureResult: "success",
      uploadSucceeded: true,
      governanceCheckoutSucceeded: "failure",
      evaluateResult: "success",
      evaluatePassed: true,
    });
    assert.equal(badCheckoutStr.passed, false);
    assert.equal(badCheckoutStr.failureCode, VERIFY_ERROR_CODES.E_CHECKOUT_FAILED);

    const contradictoryUpload = evaluateStageGate({
      mode: "ui:true",
      classifyResult: "success",
      captureResult: "success",
      uploadSucceeded: true,
      uploadResult: "failure",
      evaluateResult: "success",
      evaluatePassed: true,
    });
    assert.equal(contradictoryUpload.passed, false);
    assert.equal(contradictoryUpload.failureCode, VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);

    // Failed evaluation inside evaluateStageGate must not duplicate identical messages under both [evaluate] and [level-a]
    const evalFailGate = evaluateStageGate({
      mode: "ui:true",
      classifyResult: "success",
      captureResult: "success",
      uploadSucceeded: true,
      evaluateResult: "failure",
      evaluation: {
        passed: false,
        corruptEvidence: false,
        failureCode: VERIFY_ERROR_CODES.E_AXE_VIOLATIONS,
        errors: ["Blocking axe finding 'image-alt'"],
        stageErrors: [{ stage: "evaluate", message: "Blocking axe finding 'image-alt'" }],
      },
    });
    assert.equal(evalFailGate.passed, false);
    const matchingErrs = evalFailGate.stageErrors.filter((e) => e.message === "Blocking axe finding 'image-alt'");
    assert.equal(matchingErrs.length, 1, "identical evaluation error must not be duplicated under [level-a]");

    const undeclaredGate = evaluateStageGate({
      mode: "undeclared",
      classifyResult: "failure",
      captureResult: "skipped",
      evaluateResult: "skipped",
      classificationError: "Missing .a11y.yml at PR head",
    });
    assert.equal(undeclaredGate.passed, false);
    assert.match(undeclaredGate.summaryMarkdown, /undeclared/i);
    assert.match(undeclaredGate.summaryMarkdown, /Missing \.a11y\.yml at PR head/);
  });

  it("A11Y-10.3 / A11Y-1.10: passes ui:true only when all stages and evaluation succeed, and supports valid ui:false no-UI passes", async (t) => {
    const fx = buildCapturedEvidenceFixture(t, {
      urls: [
        {
          declaredUrl: "http://localhost:4173/",
          lighthouseScore: 0.98,
          violations: [{ id: "heading-order", impact: "moderate", nodes: [{}] }],
        },
      ],
    });
    const evalRes = await evaluateEvidence({
      evidenceDir: fx.evidenceDir,
      uploadSucceeded: true,
      artifactId: "777001",
      expectedManifestSha256: fx.manifestSha256,
      expectedRunId: fx.runId,
      expectedAttempt: fx.attempt,
      expectedHeadSha: fx.commitSha,
      expectedUrls: ["http://localhost:4173/"],
    });

    const uiGatePass = evaluateStageGate({
      mode: "ui:true",
      classifyResult: "success",
      captureResult: "success",
      uploadSucceeded: true,
      captureStatus: "complete",
      evaluateResult: "success",
      evaluation: evalRes,
    });
    assert.equal(uiGatePass.ok, true);
    assert.equal(uiGatePass.passed, true);
    assert.equal(uiGatePass.verdict, "pass");
    assert.match(uiGatePass.summaryMarkdown, /Verdict:\s*\*\*PASS\*\*/);
    assert.match(uiGatePass.summaryMarkdown, /heading-order/);
    assert.ok(uiGatePass.annotations.some((a) => a.includes("rule=heading-order")));

    const noUiGatePass = evaluateStageGate({
      mode: "ui:false",
      classifyResult: "success",
      captureResult: "skipped",
      evaluateResult: "skipped",
      rationale: "CLI-only governance repository",
      driftFiles: ["web/index.html"],
    });
    assert.equal(noUiGatePass.ok, true);
    assert.equal(noUiGatePass.passed, true);
    assert.equal(noUiGatePass.verdict, "pass");
    assert.match(noUiGatePass.summaryMarkdown, /Not applicable/i);
    assert.ok(noUiGatePass.annotations.some((a) => a.includes("web/index.html")));
  });
});

// --- Slice 6: CLI process execution, $GITHUB_OUTPUT, $GITHUB_STEP_SUMMARY, and symlink guard (A11Y-10.3, A11Y-1.10) ---

describe("A11Y-10.3 / A11Y-1.10: CLI entrypoint, GITHUB_OUTPUT heredoc safety, and step summary", () => {
  it("A11Y-10.3 / A11Y-1.10: formats safe heredoc GITHUB_OUTPUT and executes evaluator CLI end-to-end with real subprocess", async (t) => {
    const baseExemptYaml = `
exemptions:
  - repository: "KyPython/visit-taniti"
    url: "http://localhost:4173/legacy"
    rule: "color-contrast"
    reason: "Scheduled redesign"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2027-03-01"
`;
    const { cloneDir } = createTempRepoWithOrigin(t, {
      ".a11y.yml": "ui: true\nbuild: npm run build\npreview: npm run preview\nurls:\n  - http://localhost:4173/legacy\n",
      ".a11y-exempt.yml": baseExemptYaml,
    });

    const fxPass = buildCapturedEvidenceFixture(t, {
      urls: [
        {
          declaredUrl: "http://localhost:4173/legacy",
          actualUrl: "http://127.0.0.1:52222/legacy",
          lighthouseScore: 0.97,
          violations: [
            { id: "color-contrast", impact: "serious", nodes: [{ target: [".old"] }] },
            { id: "heading-order", impact: "moderate", nodes: [{ target: ["h3"] }] },
          ],
        },
      ],
    });

    const ghOutputPass = path.join(fxPass.root, "gh-output-pass.txt");
    const ghSummaryPass = path.join(fxPass.root, "gh-summary-pass.md");
    const stdoutPass = execFileSync(
      process.execPath,
      [
        EVALUATOR_CLI_PATH,
        "--evidence-dir",
        fxPass.evidenceDir,
        "--upload-succeeded",
        "true",
        "--artifact-id",
        "88001",
        "--manifest-sha256",
        fxPass.manifestSha256,
        "--run-id",
        fxPass.runId,
        "--attempt",
        String(fxPass.attempt),
        "--head-sha",
        fxPass.commitSha,
        "--config",
        path.join(cloneDir, ".a11y.yml"),
        "--repository",
        "KyPython/visit-taniti",
        "--repo",
        cloneDir,
        "--base-ref",
        "main",
        "--ephemeral-port",
        "52222",
        "--now",
        "2026-12-15T12:00:00Z",
        "--emit-annotations",
        "--github-output",
        ghOutputPass,
        "--github-step-summary",
        ghSummaryPass,
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );

    assert.match(stdoutPass, /"verdict":\s*"pass"/);
    assert.match(stdoutPass, /::warning::\[a11y\]\[axe:moderate\] rule=heading-order url=http:\/\/localhost:4173\/legacy/);

    // Also verify evaluator CLI executes cleanly when cwd is an arbitrary outside directory
    const outsideCwdStdout = execFileSync(
      process.execPath,
      [
        EVALUATOR_CLI_PATH,
        "--evidence-dir",
        fxPass.evidenceDir,
        "--upload-succeeded",
        "true",
        "--artifact-id",
        "88001",
        "--manifest-sha256",
        fxPass.manifestSha256,
        "--run-id",
        fxPass.runId,
        "--attempt",
        String(fxPass.attempt),
        "--head-sha",
        fxPass.commitSha,
        "--expected-url",
        "http://localhost:4173/legacy",
        "--repository",
        "KyPython/visit-taniti",
        "--repo",
        cloneDir,
        "--base-ref",
        "main",
        "--ephemeral-port",
        "52222",
        "--now",
        "2026-12-15T12:00:00Z",
      ],
      { cwd: fxPass.root, encoding: "utf8" },
    );
    assert.match(outsideCwdStdout, /"verdict":\s*"pass"/);

    const outputText = fs.readFileSync(ghOutputPass, "utf8");
    assert.match(outputText, /^verdict=pass$/m);
    assert.match(outputText, /^passed=true$/m);
    assert.match(outputText, /^corrupt-evidence=false$/m);
    assert.match(outputText, /^summary-markdown<<ghadelimiter_[0-9a-f]{32}$/m);

    const summaryText = fs.readFileSync(ghSummaryPass, "utf8");
    assert.match(summaryText, /## 1\. Verdict and completeness/);
    assert.match(summaryText, /Verdict:\s*\*\*PASS\*\*/);
    assert.match(summaryText, /## 4\. Active exemptions/);
    assert.match(summaryText, /color-contrast/);

    const formatted = formatEvaluatorGithubOutputs(JSON.parse(stdoutPass.slice(0, stdoutPass.lastIndexOf("}") + 1)));
    assert.match(formatted, /^verdict=pass$/m);

    // Failing run (tampered lighthouse file) -> exit code 1 + GITHUB_OUTPUT & summary written
    const lhAbs = path.join(fxPass.evidenceDir, fxPass.manifest.records[0].rawLighthouseReportPath);
    fs.writeFileSync(lhAbs, "tampered", "utf8");
    const ghOutputFail = path.join(fxPass.root, "gh-output-fail.txt");
    const ghSummaryFail = path.join(fxPass.root, "gh-summary-fail.md");

    let failExitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [
          EVALUATOR_CLI_PATH,
          "--evidence-dir",
          fxPass.evidenceDir,
          "--upload-succeeded",
          "true",
          "--artifact-id",
          "88001",
          "--manifest-sha256",
          fxPass.manifestSha256,
          "--run-id",
          fxPass.runId,
          "--attempt",
          String(fxPass.attempt),
          "--head-sha",
          fxPass.commitSha,
          "--expected-url",
          "http://localhost:4173/legacy",
          "--github-output",
          ghOutputFail,
          "--github-step-summary",
          ghSummaryFail,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
    } catch (err) {
      failExitCode = err.status ?? 1;
    }
    assert.equal(failExitCode, 1);
    const failOutText = fs.readFileSync(ghOutputFail, "utf8");
    assert.match(failOutText, /^verdict=fail$/m);
    assert.match(failOutText, /^corrupt-evidence=true$/m);
    assert.match(failOutText, /^failure-code=E_REPORT_DIGEST_MISMATCH$/m);

    // Symlinked GITHUB_STEP_SUMMARY must be refused
    const symlinkSummary = path.join(fxPass.root, "sym-summary.md");
    fs.symlinkSync(path.join(fxPass.root, "target.md"), symlinkSummary);
    let symlinkExit = 0;
    let symlinkStderr = "";
    try {
      execFileSync(
        process.execPath,
        [
          EVALUATOR_CLI_PATH,
          "--evidence-dir",
          fxPass.evidenceDir,
          "--upload-succeeded",
          "false",
          "--github-step-summary",
          symlinkSummary,
        ],
        { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err) {
      symlinkExit = err.status ?? 1;
      symlinkStderr = String(err.stderr || "");
    }
    assert.notEqual(symlinkExit, 0);
    assert.match(symlinkStderr, /symlink/i);

    // Stage-gate CLI mode for ui:false pass and undeclared fail-closed
    const noUiOut = path.join(fxPass.root, "stage-noui.txt");
    const noUiStdout = execFileSync(
      process.execPath,
      [
        EVALUATOR_CLI_PATH,
        "--stage-gate",
        "--mode",
        "ui:false",
        "--classify-result",
        "success",
        "--capture-result",
        "skipped",
        "--evaluate-result",
        "skipped",
        "--rationale",
        "CLI governance repo",
        "--github-output",
        noUiOut,
      ],
      { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    assert.match(noUiStdout, /"verdict":\s*"pass"/);
    assert.match(fs.readFileSync(noUiOut, "utf8"), /^passed=true$/m);

    let undeclaredExit = 0;
    try {
      execFileSync(
        process.execPath,
        [
          EVALUATOR_CLI_PATH,
          "--stage-gate",
          "--mode",
          "undeclared",
          "--classify-result",
          "failure",
          "--capture-result",
          "skipped",
          "--evaluate-result",
          "skipped",
          "--classification-error",
          "Missing .a11y.yml",
        ],
        { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err) {
      undeclaredExit = err.status ?? 1;
    }
    assert.equal(undeclaredExit, 1);

    // GOVERNANCE_CHECKOUT_SUCCEEDED non-"true" env values ("failure", "skipped", "") MUST fail closed
    const fxEnv = buildCapturedEvidenceFixture(t, {
      urls: [{ declaredUrl: "http://localhost:4173/legacy", lighthouseScore: 0.98, violations: [] }],
    });
    for (const badEnvVal of ["failure", "cancelled", "skipped", ""]) {
      let envFailExit = 0;
      let envOut = "";
      try {
        execFileSync(
          process.execPath,
          [
            EVALUATOR_CLI_PATH,
            "--evidence-dir",
            fxEnv.evidenceDir,
            "--upload-succeeded",
            "true",
            "--artifact-id",
            "88001",
            "--manifest-sha256",
            fxEnv.manifestSha256,
            "--run-id",
            fxEnv.runId,
            "--attempt",
            String(fxEnv.attempt),
            "--head-sha",
            fxEnv.commitSha,
            "--expected-url",
            "http://localhost:4173/legacy",
          ],
          {
            cwd: REPO_ROOT,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, GOVERNANCE_CHECKOUT_SUCCEEDED: badEnvVal },
          },
        );
      } catch (err) {
        envFailExit = err.status ?? 1;
        envOut = String(err.stdout || "");
      }
      assert.equal(envFailExit, 1, `GOVERNANCE_CHECKOUT_SUCCEEDED=${JSON.stringify(badEnvVal)} must fail closed`);
      assert.match(envOut, /"failureCode":\s*"E_CHECKOUT_FAILED"/);
    }

    // --evaluation-json and --drift-files-json must reject __proto__ prototype pollution keys
    const pollutedEvalPath = path.join(fxPass.root, "polluted-eval.json");
    fs.writeFileSync(pollutedEvalPath, '{"passed":true,"__proto__":{"polluted":true}}', "utf8");
    let protoCliExit = 0;
    try {
      execFileSync(
        process.execPath,
        [
          EVALUATOR_CLI_PATH,
          "--stage-gate",
          "--mode",
          "ui:true",
          "--classify-result",
          "success",
          "--capture-result",
          "success",
          "--upload-succeeded",
          "true",
          "--evaluate-result",
          "success",
          "--evaluation-json",
          pollutedEvalPath,
        ],
        { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err) {
      protoCliExit = err.status ?? 1;
    }
    assert.notEqual(protoCliExit, 0);

    let protoDriftExit = 0;
    try {
      execFileSync(
        process.execPath,
        [
          EVALUATOR_CLI_PATH,
          "--stage-gate",
          "--mode",
          "ui:false",
          "--classify-result",
          "success",
          "--capture-result",
          "skipped",
          "--evaluate-result",
          "skipped",
          "--drift-files-json",
          '{"__proto__":["a.html"]}',
        ],
        { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err) {
      protoDriftExit = err.status ?? 1;
    }
    assert.notEqual(protoDriftExit, 0);
  });
});
