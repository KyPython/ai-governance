import { EventEmitter } from "node:events";
import http from "node:http";
import { Duplex } from "node:stream";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateEvidence, VERIFY_ERROR_CODES } from "../../scripts/accessibility/evaluator.js";

import {
  buildAxeInvocationPlans,
  buildLhciCollectArgs,
  runAxeOnce,
  runCapture,
  runLighthouseOnce,
} from "../../scripts/accessibility/capture.js";
import {
  EVIDENCE_SCHEMA_VERSION,
  REQUIRED_URL_EVIDENCE_FIELDS,
  appendStageError,
  buildUploadArtifactMetadata,
  createUrlSlug,
  finalizeEvidenceManifest,
  formatEvidenceGithubOutputs,
  recordUrlEvidence,
  resolveUrlEvidenceDir,
  sha256Bytes,
  sha256File,
} from "../../scripts/accessibility/evidence.js";

function makeTempDir(t, prefix = "a11y-evidence-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// --- Slice 1: Collision-free per-URL evidence layout & path safety (A11Y-10.1, A11Y-10.4) ---

test("A11Y-10.1 / A11Y-10.4: resolveUrlEvidenceDir creates collision-free traversal-safe <evidenceRoot>/<url-slug>/<run-id>-<attempt> directories and isolates reruns", (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const gateDir = path.join(root, "gate");
  const evidenceRoot = path.join(root, "evidence");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(gateDir, { recursive: true });

  const urls = [
    "http://localhost:4173/",
    "http://localhost:4173/a-b",
    "http://localhost:4173/a/b",
    "http://localhost:4173/a/b?tab=1",
    "http://localhost:4173/a/b?tab=2",
    "http://localhost:4173/#/dashboard",
    "http://localhost:4173/#/settings",
    "http://localhost:4173/..%2F..%2Fetc%2Fpasswd",
  ];

  const slugs = urls.map((u) => createUrlSlug(u));
  assert.equal(new Set(slugs).size, urls.length, "distinct URLs must produce distinct slugs without collisions");

  for (const slug of slugs) {
    assert.match(slug, /^[a-z0-9._-]+$/i);
    assert.equal(slug === "." || slug === "..", false);
    assert.equal(slug.includes(".."), false);
    assert.equal(slug.includes("/"), false);
    assert.equal(slug.includes("\\"), false);
  }

  const run1Attempt1 = resolveUrlEvidenceDir({
    evidenceRoot,
    url: "http://localhost:4173/a/b?tab=1",
    runId: "987654",
    attempt: 1,
    workspaceDir,
    gateDir,
  });
  const run1Attempt2 = resolveUrlEvidenceDir({
    evidenceRoot,
    url: "http://localhost:4173/a/b?tab=1",
    runId: "987654",
    attempt: 2,
    workspaceDir,
    gateDir,
  });

  assert.equal(run1Attempt1.slug, run1Attempt2.slug);
  assert.notEqual(run1Attempt1.absDir, run1Attempt2.absDir);
  assert.equal(run1Attempt1.relDir, `${run1Attempt1.slug}/987654-1`);
  assert.equal(run1Attempt2.relDir, `${run1Attempt2.slug}/987654-2`);

  const relFromEvidence = path.relative(fs.realpathSync(evidenceRoot), fs.realpathSync(run1Attempt1.absDir));
  assert.equal(relFromEvidence.startsWith(".."), false);
  assert.equal(path.isAbsolute(relFromEvidence), false);
});

test("A11Y-10.1 / A11Y-10.4: rejects evidenceRoot inside PR workspace, gateDir, symlinks, and invalid runId/attempt", (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const gateDir = path.join(root, "gate");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(gateDir, { recursive: true });

  // Inside PR workspace -> rejected
  assert.throws(
    () =>
      resolveUrlEvidenceDir({
        evidenceRoot: path.join(workspaceDir, "evidence"),
        url: "http://localhost:4173/",
        runId: "100",
        attempt: 1,
        workspaceDir,
        gateDir,
      }),
    /workspace/i,
  );

  // A11Y-1.8: two leading dots in a *name* do not leave the workspace.
  for (const parent of [workspaceDir, gateDir]) {
    assert.throws(
      () => resolveUrlEvidenceDir({
        evidenceRoot: path.join(parent, "..evidence", "reports"),
        url: "http://localhost:4173/",
        runId: "100",
        attempt: 1,
        workspaceDir,
        gateDir,
      }),
      /must remain outside/,
    );
  }

  // Inside gateDir -> rejected
  assert.throws(
    () =>
      resolveUrlEvidenceDir({
        evidenceRoot: path.join(gateDir, "evidence"),
        url: "http://localhost:4173/",
        runId: "100",
        attempt: 1,
        workspaceDir,
        gateDir,
      }),
    /gate/i,
  );

  // Symlinked evidenceRoot -> rejected
  const realTarget = path.join(root, "real-target");
  const symlinkEvidence = path.join(root, "symlink-evidence");
  fs.mkdirSync(realTarget, { recursive: true });
  fs.symlinkSync(realTarget, symlinkEvidence);
  assert.throws(
    () =>
      resolveUrlEvidenceDir({
        evidenceRoot: symlinkEvidence,
        url: "http://localhost:4173/",
        runId: "100",
        attempt: 1,
        workspaceDir,
        gateDir,
      }),
    /symlink/i,
  );

  // Traversal in runId or invalid attempt -> rejected
  const validEvidence = path.join(root, "evidence");
  for (const badRunId of ["../escape", "123/456", "..", ".", "", "a b"]) {
    assert.throws(() =>
      resolveUrlEvidenceDir({
        evidenceRoot: validEvidence,
        url: "http://localhost:4173/",
        runId: badRunId,
        attempt: 1,
        workspaceDir,
        gateDir,
      }),
    );
  }
  for (const badAttempt of [0, -1, 1.5, "abc", null]) {
    assert.throws(() =>
      resolveUrlEvidenceDir({
        evidenceRoot: validEvidence,
        url: "http://localhost:4173/",
        runId: "100",
        attempt: badAttempt,
        workspaceDir,
        gateDir,
      }),
    );
  }
});

// --- Slice 2: Per-URL field completeness & toolError vs violations distinction (A11Y-10.1) ---

test("A11Y-10.1: recordUrlEvidence captures all required fields, computes raw report SHA-256 digests, and keeps violations distinct from toolError", (t) => {
  const root = makeTempDir(t);
  const evidenceRoot = path.join(root, "evidence");
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(workspaceDir, { recursive: true });

  const rawAxe = JSON.stringify([
    {
      url: "http://127.0.0.1:45123/checkout",
      violations: [
        { id: "image-alt", impact: "critical", nodes: [{ target: ["img.hero"] }] },
        { id: "label-content-name-mismatch", impact: "serious", nodes: [{ target: ["button.pay"] }] },
      ],
    },
  ]);
  const rawLh = JSON.stringify({
    lighthouseVersion: "12.0.0",
    requestedUrl: "http://127.0.0.1:45123/checkout",
    finalDisplayedUrl: "http://127.0.0.1:45123/checkout",
    categories: { accessibility: { score: 0.72 } },
  });

  const recWithViolations = recordUrlEvidence({
    evidenceRoot,
    workspaceDir,
    runId: "42001",
    attempt: 1,
    commitSha: "a".repeat(40),
    timestamp: "2026-12-15T19:10:00.000Z",
    declaredUrl: "http://localhost:4173/checkout",
    actualUrl: "http://127.0.0.1:45123/checkout",
    readinessStatus: 200,
    readinessCondition: { url: "http://localhost:4173/healthz", timeoutMs: 30000 },
    readinessPollOutcome: "ready",
    rawAxeReportBytes: rawAxe,
    rawLighthouseReportBytes: rawLh,
    axeExitCode: 0,
    lighthouseExitCode: 0,
    axeStdout: "axe scanned 1 url\n",
    axeStderr: "",
    lighthouseStdout: "lhci done\n",
    lighthouseStderr: "",
    axeCliVersion: "4.10.2",
    axeCoreVersion: "4.10.2",
    lhciCliVersion: "0.15.1",
    browserName: "chromium",
    browserVersion: "131.0.6778.85",
    browserSha256: "b".repeat(64),
    driverVersion: "131.0.6778.85",
    driverSha256: "c".repeat(64),
    viewport: { width: 1280, height: 720 },
    emulation: {
      formFactor: "desktop",
      screenEmulation: { mobile: false, width: 1280, height: 720, deviceScaleFactor: 1, disabled: false },
      throttlingMethod: "provided",
    },
    startingState: "signed-out",
    toolError: false,
  });

  for (const field of REQUIRED_URL_EVIDENCE_FIELDS) {
    assert.equal(Object.hasOwn(recWithViolations, field), true, `missing required field '${field}'`);
    assert.notEqual(recWithViolations[field], undefined, `field '${field}' must not be undefined`);
  }

  assert.equal(recWithViolations.toolError, false, "valid reports with a11y violations must NOT set toolError=true");
  assert.equal(recWithViolations.declaredUrl, "http://localhost:4173/checkout");
  assert.equal(recWithViolations.actualUrl, "http://127.0.0.1:45123/checkout");
  assert.equal(recWithViolations.readinessStatus, 200);
  assert.equal(recWithViolations.readinessPollOutcome, "ready");
  assert.equal(recWithViolations.rawAxeReportSha256, sha256Bytes(rawAxe));
  assert.equal(recWithViolations.rawLighthouseReportSha256, sha256Bytes(rawLh));
  assert.equal(
    recWithViolations.rawAxeReportPath.startsWith(`${createUrlSlug("http://localhost:4173/checkout")}/42001-1/`),
    true,
  );
  assert.equal(
    fs.readFileSync(path.join(evidenceRoot, recWithViolations.rawAxeReportPath), "utf8"),
    rawAxe,
  );
  assert.equal(
    fs.readFileSync(path.join(evidenceRoot, recWithViolations.rawLighthouseReportPath), "utf8"),
    rawLh,
  );

  // Genuine scanner crash or missing report sets toolError: true
  const recToolFailure = recordUrlEvidence({
    evidenceRoot,
    workspaceDir,
    runId: "42001",
    attempt: 2,
    commitSha: "a".repeat(40),
    timestamp: "2026-12-15T19:12:00.000Z",
    declaredUrl: "http://localhost:4173/checkout",
    actualUrl: null,
    readinessStatus: null,
    readinessCondition: { url: "http://localhost:4173/healthz", timeoutMs: 30000 },
    readinessPollOutcome: "timeout",
    rawAxeReportBytes: null,
    rawLighthouseReportBytes: null,
    axeExitCode: null,
    lighthouseExitCode: null,
    axeStdout: "",
    axeStderr: "",
    lighthouseStdout: "",
    lighthouseStderr: "",
    axeCliVersion: "4.10.2",
    axeCoreVersion: "4.10.2",
    lhciCliVersion: "0.15.1",
    browserName: "chromium",
    browserVersion: "131.0.6778.85",
    browserSha256: "b".repeat(64),
    driverVersion: "131.0.6778.85",
    driverSha256: "c".repeat(64),
    viewport: { width: 1280, height: 720 },
    emulation: {
      formFactor: "desktop",
      screenEmulation: { mobile: false, width: 1280, height: 720, deviceScaleFactor: 1, disabled: false },
      throttlingMethod: "provided",
    },
    startingState: null,
    toolError: true,
    toolErrorReason: "Readiness poll timed out after 30000ms",
  });

  assert.equal(recToolFailure.toolError, true);
  assert.equal(recToolFailure.rawAxeReportPath, null);
  assert.equal(recToolFailure.rawAxeReportSha256, null);
  assert.equal(recToolFailure.rawLighthouseReportPath, null);
  assert.equal(recToolFailure.rawLighthouseReportSha256, null);
  assert.equal(recToolFailure.startingState, null);
});

test("A11Y-10.1: refuses symlinked raw report files inside evidence directory", (t) => {
  const root = makeTempDir(t);
  const evidenceRoot = path.join(root, "evidence");
  const dirInfo = resolveUrlEvidenceDir({
    evidenceRoot,
    url: "http://localhost:4173/",
    runId: "501",
    attempt: 1,
  });
  const decoy = path.join(root, "secret.json");
  fs.writeFileSync(decoy, '{"violations":[]}', "utf8");
  const symReport = path.join(dirInfo.absDir, "axe-report.json");
  fs.symlinkSync(decoy, symReport);

  assert.throws(
    () =>
      recordUrlEvidence({
        evidenceRoot,
        runId: "501",
        attempt: 1,
        commitSha: "d".repeat(40),
        timestamp: "2026-12-15T19:15:00.000Z",
        declaredUrl: "http://localhost:4173/",
        actualUrl: "http://127.0.0.1:4173/",
        readinessStatus: 200,
        readinessCondition: { url: "http://localhost:4173/", timeoutMs: 5000 },
        readinessPollOutcome: "ready",
        rawAxeReportFile: symReport,
        rawLighthouseReportBytes: '{"categories":{"accessibility":{"score":1}}}',
        axeExitCode: 0,
        lighthouseExitCode: 0,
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
        startingState: null,
        toolError: false,
      }),
    /symlink/i,
  );
});

// --- Slice 3: Failed-stage diagnostics, manifestSha256, and upload contract (A11Y-10.1, A11Y-10.2) ---

test("A11Y-10.1 / A11Y-10.2: appendStageError writes stage-errors.log and finalizeEvidenceManifest still emits manifest.json, manifestSha256, and upload contract on early failure", (t) => {
  const root = makeTempDir(t);
  const evidenceRoot = path.join(root, "evidence");
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(workspaceDir, { recursive: true });

  const errEntry = appendStageError({
    evidenceRoot,
    workspaceDir,
    stage: "build",
    message: "Container build exited with code 2",
    exitCode: 2,
    stdout: "vite build\n",
    stderr: "ERR_BUILD_FAILED\n",
    timestamp: "2026-12-15T19:20:00.000Z",
  });

  const stageLogPath = path.join(evidenceRoot, "stage-errors.log");
  assert.equal(fs.existsSync(stageLogPath), true);
  const stageLogText = fs.readFileSync(stageLogPath, "utf8");
  assert.match(stageLogText, /\[build\]/);
  assert.match(stageLogText, /Container build exited with code 2/);
  assert.match(stageLogText, /ERR_BUILD_FAILED/);

  const finalized = finalizeEvidenceManifest({
    evidenceRoot,
    workspaceDir,
    runId: "778899",
    attempt: 3,
    commitSha: "e".repeat(40),
    timestamp: "2026-12-15T19:20:05.000Z",
    records: [],
    stageErrors: [errEntry],
  });

  assert.equal(fs.existsSync(finalized.manifestPath), true);
  assert.equal(finalized.manifestSha256, sha256File(finalized.manifestPath));
  assert.equal(finalized.manifest.schemaVersion, EVIDENCE_SCHEMA_VERSION);
  assert.equal(finalized.manifest.status, "failed");
  assert.equal(finalized.manifest.toolError, true);
  assert.equal(finalized.manifest.runId, "778899");
  assert.equal(finalized.manifest.attempt, 3);
  assert.equal(finalized.manifest.commitSha, "e".repeat(40));
  assert.equal(finalized.manifest.stageErrorsLogPath, "stage-errors.log");
  assert.equal(finalized.manifest.stageErrorsLogSha256, sha256File(stageLogPath));
  assert.equal(finalized.manifest.records.length, 0);

  // Verify A11Y-10.2 upload-artifact contract metadata
  assert.equal(finalized.uploadMetadata.ifCondition, "always()");
  assert.equal(finalized.uploadMetadata.ifNoFilesFound, "error");
  assert.equal(finalized.uploadMetadata.artifactName, "a11y-evidence-778899-3");
  assert.equal(finalized.uploadMetadata.manifestSha256, finalized.manifestSha256);
  assert.equal(finalized.uploadMetadata.runId, "778899");
  assert.equal(finalized.uploadMetadata.runAttempt, "3");
  assert.deepEqual(finalized.uploadMetadata.requiredOutputKeys, [
    "artifact-id",
    "artifact-name",
    "manifest-sha256",
    "run-id",
    "run-attempt",
  ]);

  const ghOutputs = formatEvidenceGithubOutputs({
    manifestSha256: finalized.manifestSha256,
    uploadMetadata: finalized.uploadMetadata,
    status: finalized.manifest.status,
    stageErrorsCount: 1,
  });
  assert.match(ghOutputs, /^artifact-name=a11y-evidence-778899-3$/m);
  assert.match(ghOutputs, new RegExp(`^manifest-sha256=${finalized.manifestSha256}$`, "m"));
  assert.match(ghOutputs, /^run-id=778899$/m);
  assert.match(ghOutputs, /^run-attempt=3$/m);
  assert.match(ghOutputs, /^capture-status=failed$/m);

  const directContract = buildUploadArtifactMetadata({
    runId: "778899",
    attempt: 3,
    manifestSha256: finalized.manifestSha256,
    evidenceRoot,
  });
  assert.equal(directContract.ifCondition, "always()");
  assert.equal(directContract.ifNoFilesFound, "error");
});

test("A11Y-10.1 / A11Y-10.2: finalizeEvidenceManifest computes raw report SHA-256 digests from disk and fails closed if a non-toolError record is missing a raw report", (t) => {
  const root = makeTempDir(t);
  const evidenceRoot = path.join(root, "evidence");
  const rawAxe = JSON.stringify([{ url: "http://127.0.0.1:4173/", violations: [] }]);
  const rawLh = JSON.stringify({ categories: { accessibility: { score: 0.98 } } });

  const deferredRecord = recordUrlEvidence({
    evidenceRoot,
    runId: "9001",
    attempt: 1,
    commitSha: "f".repeat(40),
    timestamp: "2026-12-15T19:22:00.000Z",
    declaredUrl: "http://localhost:4173/",
    actualUrl: "http://127.0.0.1:4173/",
    readinessStatus: 200,
    readinessCondition: { url: "http://localhost:4173/", timeoutMs: 10000 },
    readinessPollOutcome: "ready",
    rawAxeReportBytes: rawAxe,
    rawLighthouseReportBytes: rawLh,
    axeExitCode: 0,
    lighthouseExitCode: 0,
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
    startingState: null,
    toolError: false,
    hashFiles: false,
  });

  // Digest intentionally deferred until after container cleanup
  assert.equal(deferredRecord.rawAxeReportSha256, null);
  assert.equal(deferredRecord.rawLighthouseReportSha256, null);

  const finalized = finalizeEvidenceManifest({
    evidenceRoot,
    runId: "9001",
    attempt: 1,
    commitSha: "f".repeat(40),
    timestamp: "2026-12-15T19:22:01.000Z",
    records: [deferredRecord],
    stageErrors: [],
  });

  assert.equal(finalized.manifest.status, "complete");
  assert.equal(finalized.manifest.toolError, false);
  assert.equal(finalized.manifest.records[0].rawAxeReportSha256, sha256Bytes(rawAxe));
  assert.equal(finalized.manifest.records[0].rawLighthouseReportSha256, sha256Bytes(rawLh));

  // If raw report disappears before digesting on a toolError=false record, fail closed
  fs.rmSync(path.join(evidenceRoot, deferredRecord.rawAxeReportPath));
  assert.throws(
    () =>
      finalizeEvidenceManifest({
        evidenceRoot,
        runId: "9001",
        attempt: 1,
        commitSha: "f".repeat(40),
        timestamp: "2026-12-15T19:22:02.000Z",
        records: [deferredRecord],
        stageErrors: [],
      }),
    /missing|ENOENT/i,
  );
});

// --- Slice 6: Multi-URL capture orchestration, axe < 4.14.0 rule enablement, fail-closed tools (A11Y-1.5, A11Y-1.7, A11Y-2.2, A11Y-2.4, A11Y-10.1, A11Y-10.2, A11Y-10.4) ---

function createInMemoryHttpTransport(handler, expectedHost = "127.0.0.1", expectedPort = 45123) {
  const server = http.createServer(handler);
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => {
    let clientSide;
    let serverSide;
    const initSock = (s) => {
      s.setTimeout = () => s;
      s.setNoDelay = () => s;
      s.setKeepAlive = () => s;
      s.ref = () => s;
      s.unref = () => s;
    };
    const makeHalf = (peer) =>
      new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          if (!peer().destroyed) peer().push(chunk);
          cb();
        },
        final(cb) {
          if (!peer().destroyed) peer().push(null);
          cb();
        },
        destroy(err, cb) {
          if (!peer().destroyed) peer().destroy();
          cb(err);
        },
      });
    clientSide = makeHalf(() => serverSide);
    serverSide = makeHalf(() => clientSide);
    initSock(clientSide);
    initSock(serverSide);
    serverSide.remoteAddress = "127.0.0.1";
    queueMicrotask(() => server.emit("connection", serverSide));
    return clientSide;
  };

  return {
    httpRequest(options, cb) {
      if (options.hostname !== expectedHost || Number(options.port) !== Number(expectedPort)) {
        const req = new EventEmitter();
        req.destroyed = false;
        req.destroy = () => {
          req.destroyed = true;
          return req;
        };
        req.end = () => {
          queueMicrotask(() => req.emit("error", Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" })));
          return req;
        };
        return req;
      }
      return http.request({ ...options, agent }, cb);
    },
    close() {
      server.closeAllConnections();
      agent.destroy();
    },
  };
}

function makePinnedTestBinaries(root) {
  const browserPath = path.join(root, "bin", "chromium");
  const driverPath = path.join(root, "bin", "chromedriver");
  fs.mkdirSync(path.dirname(browserPath), { recursive: true });
  const browserBytes = Buffer.from("#!/bin/sh\necho Chromium\n");
  const driverBytes = Buffer.from("#!/bin/sh\necho ChromeDriver\n");
  fs.writeFileSync(browserPath, browserBytes, { mode: 0o755 });
  fs.writeFileSync(driverPath, driverBytes, { mode: 0o755 });
  return {
    browser: {
      name: "chromium",
      binaryPath: browserPath,
      expectedSha256: sha256Bytes(browserBytes),
      expectedVersion: "131.0.6778.85",
      actualVersion: "131.0.6778.85",
    },
    driver: {
      binaryPath: driverPath,
      expectedSha256: sha256Bytes(driverBytes),
      expectedVersion: "131.0.6778.85",
      actualVersion: "131.0.6778.85",
    },
  };
}

test("A11Y-1.7 / A11Y-2.2: buildAxeInvocationPlans enables label-content-name-mismatch when axe-core < 4.14.0 and builds discrete LHCI args", () => {
  const plansLegacy = buildAxeInvocationPlans({
    url: "http://127.0.0.1:45123/about",
    savePath: "/tmp/ev/axe-report.json",
    extraSavePath: "/tmp/ev/axe-253.json",
    axeCoreVersion: "4.10.2",
    chromePath: "/usr/bin/chromium",
    chromedriverPath: "/usr/bin/chromedriver",
    viewport: { width: 1280, height: 720 },
  });
  assert.equal(plansLegacy.length, 2);
  assert.deepEqual(plansLegacy[0].args.tags, ["wcag2a", "wcag21a", "wcag22a"]);
  assert.deepEqual(plansLegacy[1].args.rules, ["label-content-name-mismatch"]);
  for (const { args, savePath } of plansLegacy) {
    assert.equal(args.url, "http://127.0.0.1:45123/about");
    assert.equal(Boolean(args.exit), false);
    assert.equal(args.chromePath, "/usr/bin/chromium");
    assert.equal(args.chromedriverPath, "/usr/bin/chromedriver");
    assert.deepEqual(args.chromeOptions, ["window-size=1280,720"]);
    assert.equal(args.save, path.basename(savePath));
    assert.equal(path.join(args.dir, args.save), savePath);
  }

  const plansModern = buildAxeInvocationPlans({
    url: "http://127.0.0.1:45123/about",
    savePath: "/tmp/ev/axe-report.json",
    extraSavePath: "/tmp/ev/axe-253.json",
    axeCoreVersion: "4.14.0",
    viewport: { width: 1440, height: 900 },
  });
  assert.equal(plansModern.length, 1);
  assert.deepEqual(plansModern[0].args.tags, ["wcag2a", "wcag21a", "wcag22a"]);
  assert.deepEqual(plansModern[0].args.chromeOptions, ["window-size=1440,900"]);

  const lhciArgs = buildLhciCollectArgs({
    url: "http://127.0.0.1:45123/about",
    viewport: { width: 1440, height: 900 },
    emulation: {
      formFactor: "desktop",
      screenEmulation: { mobile: false, width: 1440, height: 900, deviceScaleFactor: 1, disabled: false },
      throttlingMethod: "provided",
    },
    chromePath: "/usr/bin/chromium",
  });
  assert.equal(lhciArgs.url, "http://127.0.0.1:45123/about");
  assert.equal(lhciArgs.numberOfRuns, 1);
  assert.equal(lhciArgs.chromePath, "/usr/bin/chromium");
  assert.deepEqual(lhciArgs.settings.onlyCategories, ["accessibility"]);
  assert.equal(lhciArgs.settings.screenEmulation.width, 1440);
  assert.equal(lhciArgs.settings.screenEmulation.height, 900);
  assert.throws(() => buildLhciCollectArgs({ url: lhciArgs.url, numberOfRuns: 2 }), /pinned at 1/);
});

test("A11Y-2.4: use the single-attempt Lighthouse runner even when a second attempt would succeed", async () => {
  const url = "http://127.0.0.1:45123/checkout";
  const settings = { onlyCategories: ["accessibility"] };
  let attempts = 0;
  const runner = {
    async run(target, options) {
      attempts += 1;
      assert.equal(target, url);
      assert.deepEqual(options, { settings, chromePath: "/pinned/chrome" });
      if (attempts === 1) throw new Error("first attempt failed");
      return "{}";
    },
    async runUntilSuccess() {
      assert.fail("LHCI collect would retry after a failed browser invocation");
    },
  };
  const args = { url, settings, chromePath: "/pinned/chrome", numberOfRuns: 1 };
  await assert.rejects(runLighthouseOnce(runner, args), /first attempt failed/);
  assert.equal(attempts, 1);
});

test("A11Y-10.1: keep Lighthouse runtime diagnostics for this URL without accepting a failed run", async () => {
  const url = "http://127.0.0.1:45123/empty";
  const runtimeError = { code: "NO_FCP", message: "The page did not paint" };
  const report = JSON.stringify({ requestedUrl: url, runtimeError, categories: {} });
  const retained = [];
  for (const stdout of [
    report,
    JSON.stringify({ requestedUrl: "http://127.0.0.1:45124/wrong", runtimeError }),
    JSON.stringify({ requestedUrl: url, categories: { accessibility: { score: 1 } } }),
    "not a report",
    "null",
  ]) {
    const failure = Object.assign(new Error("Lighthouse failed with exit code 1"), { stdout });
    const runner = { async run() { throw failure; } };
    await assert.rejects(
      runLighthouseOnce(runner, { url, numberOfRuns: 1 }, (raw) => retained.push(raw)),
      (error) => error === failure,
    );
  }
  assert.deepEqual(retained, [report]);
});

test("A11Y-10.1 / A11Y-10.4 / A11Y-2.2 / A11Y-2.4: runCapture scans EVERY url in urls[] with both axe (<4.14.0 2.5.3 rule) and Lighthouse, preserves post-redirect actualUrl, and distinguishes violations from tool errors", async (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const evidenceRoot = path.join(root, "evidence");
  const gateDir = path.join(root, "gate");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(gateDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, "index.html"), "<h1>hi</h1>", "utf8");

  const pinnedTools = makePinnedTestBinaries(root);
  let readyCalls = 0;
  const transport = createInMemoryHttpTransport((req, res) => {
    if (req.url === "/healthz") {
      readyCalls += 1;
      if (readyCalls < 2) {
        res.writeHead(503);
        res.end("booting");
        return;
      }
      res.writeHead(200);
      res.end("ready");
      return;
    }
    if (req.url === "/legacy-home") {
      res.writeHead(302, { Location: "/home?v=2" });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<main><h1>Page</h1></main>");
  }, "127.0.0.1", 45123);
  t.after(() => transport.close());

  const axeCalls = [];
  const lhCalls = [];
  let containerRemoved = false;

  const result = await runCapture({
    config: {
      ui: true,
      build: "npm run build",
      preview: "npm run preview -- --port 4173",
      urls: [
        "http://localhost:4173/",
        "http://localhost:4173/legacy-home#/app",
        "http://localhost:4173/checkout",
      ],
      waitOn: "http://localhost:4173/healthz",
      waitOnTimeoutMs: 2000,
      viewport: { width: 1440, height: 900 },
      startingState: "guest-cart",
    },
    evidenceRoot,
    workspaceDir,
    gateDir,
    copyWorkspace: false,
    port: 45123,
    runId: "55001",
    attempt: 1,
    commitSha: "1".repeat(40),
    image: "node:22.14.0-bookworm-slim",
    user: "1001:127",
    pollIntervalMs: 5,
    sleepFn: async () => {},
    timestamp: () => "2026-12-15T19:30:00.000Z",
    tools: {
      axeCliVersion: "4.10.2",
      axeCoreVersion: "4.10.2",
      lhciCliVersion: "0.15.1",
      ...pinnedTools,
    },
    httpRequest: transport.httpRequest,
    containerRunner: {
      start: async () => ({ containerId: "cid-55001" }),
      inspect: async () => ({ running: true, exitCode: null }),
      logs: async () => "server listening on 4173\n",
      remove: async () => {
        containerRemoved = true;
      },
    },
    scannerRunner: {
      runAxe: async ({ args }) => {
        axeCalls.push(args);
        const outPath = path.join(args.dir, args.save);
        const targetUrl = args.url;
        const isMismatchPass = args.rules?.includes("label-content-name-mismatch");
        const violations =
          !isMismatchPass && targetUrl.endsWith("/checkout")
            ? [{ id: "image-alt", impact: "critical", nodes: [{ target: ["img"] }] }]
            : isMismatchPass && targetUrl.endsWith("/checkout")
              ? [{ id: "label-content-name-mismatch", impact: "serious", nodes: [{ target: ["button"] }] }]
              : [];
        fs.writeFileSync(
          outPath,
          JSON.stringify([{ url: targetUrl, violations, passes: [{ id: "document-title" }] }]),
          "utf8",
        );
        return { exitCode: 0, renderedTextLength: 18, stdout: `axe ok ${targetUrl}`, stderr: "" };
      },
      runLighthouse: async ({ args, cwd }) => {
        lhCalls.push(args);
        const lhDir = path.join(cwd, ".lighthouseci");
        fs.mkdirSync(lhDir, { recursive: true });
        const urlArg = args.url;
        const score = urlArg.endsWith("/checkout") ? 0.78 : 0.99;
        fs.writeFileSync(
          path.join(lhDir, "lhr-1.json"),
          JSON.stringify({
            requestedUrl: urlArg,
            finalDisplayedUrl: urlArg,
            categories: { accessibility: { score } },
          }),
          "utf8",
        );
        return { exitCode: 0, stdout: `lh ok ${urlArg}`, stderr: "" };
      },
    },
  });

  assert.equal(containerRemoved, true);
  assert.equal(result.ok, true, "capture completes cleanly even when /checkout has a11y violations & score < 0.95");
  assert.equal(result.manifest.status, "complete");
  assert.equal(result.manifest.toolError, false);
  assert.equal(result.manifest.records.length, 3, "every declared URL must be scanned and recorded");

  // 3 URLs * 2 axe passes (wcag tags + label-content-name-mismatch for 4.10.2 < 4.14.0) = 6 axe runs
  assert.equal(axeCalls.length, 6);
  assert.equal(lhCalls.length, 3);

  const checkoutRec = result.manifest.records.find((r) => r.declaredUrl === "http://localhost:4173/checkout");
  assert.equal(checkoutRec.toolError, false);
  assert.deepEqual(checkoutRec.viewport, { width: 1440, height: 900 });
  assert.equal(checkoutRec.startingState, "guest-cart");
  const checkoutAxe = JSON.parse(fs.readFileSync(path.join(evidenceRoot, checkoutRec.rawAxeReportPath), "utf8"));
  const ruleIds = checkoutAxe.flatMap((r) => r.violations).map((v) => v.id);
  assert.deepEqual(ruleIds.sort(), ["image-alt", "label-content-name-mismatch"]);

  const redirectRec = result.manifest.records.find(
    (r) => r.declaredUrl === "http://localhost:4173/legacy-home#/app",
  );
  assert.equal(redirectRec.actualUrl, "http://127.0.0.1:45123/home?v=2#/app");
  assert.deepEqual(axeCalls.slice(2, 4).map((call) => call.url), [redirectRec.actualUrl, redirectRec.actualUrl]);
  assert.equal(lhCalls[1].url, redirectRec.actualUrl);
  assert.equal(redirectRec.readinessStatus, 200);
  assert.equal(redirectRec.readinessPollOutcome, "ready");
});

test("A11Y-10.3: capture and evaluation distinguish a rendered page from an empty shell with clean scans", async (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(workspaceDir);
  const port = 45126;
  const transport = createInMemoryHttpTransport((_req, res) => res.end("<div id='root'></div>"), "127.0.0.1", port);
  t.after(() => transport.close());
  const urls = ["text-button", "empty", "icon-button", "image", "hidden"].map(
    (route) => `http://localhost:4173/${route}`,
  );
  const evidenceRoot = path.join(root, "evidence");
  const commitSha = "6".repeat(40);
  const visits = [];
  const result = await runCapture({
    config: {
      ui: true, build: "npm run build", preview: "npm run preview", urls,
      waitOnTimeoutMs: 500, viewport: { width: 1280, height: 720 },
    },
    evidenceRoot, workspaceDir, copyWorkspace: false, port,
    runId: "55004", attempt: 1, commitSha,
    tools: { ...makePinnedTestBinaries(root), axeCliVersion: "4.14.1", axeCoreVersion: "4.14.1", lhciCliVersion: "0.18.0" },
    httpRequest: transport.httpRequest,
    containerRunner: {
      start: async () => ({ containerId: "cid-55004" }),
      inspect: async () => ({ running: true }),
      logs: async () => "",
      remove: async () => {},
    },
    scannerRunner: {
      runAxe: async ({ args }) => {
        let page;
        const driver = {
          async get(url) { page = url; visits.push(url); },
          async getCurrentUrl() { return page; },
          async findElement(locator) {
            assert.deepEqual(locator, { css: "body" });
            return { getText: async () => page.endsWith("/text-button") ? " Hello world " : " \n " };
          },
          async findElements({ css }) {
            assert.match(css, /\bbutton\b/);
            assert.match(css, /\bimg\b/);
            assert.doesNotMatch(css, /\b(?:div|body|main)\s*(?:,|$)/);
            if (page.endsWith("/empty")) return [];
            return [{ isDisplayed: async () => false }, { isDisplayed: async () => !page.endsWith("/hidden") }];
          },
        };
        const { report, ...measurement } = await runAxeOnce(driver, args.url, async () => ({ url: page, violations: [] }));
        fs.writeFileSync(path.join(args.dir, args.save), JSON.stringify([report]));
        return { exitCode: 0, ...measurement };
      },
      runLighthouse: async ({ args, cwd }) => {
        const dir = path.join(cwd, ".lighthouseci");
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "lhr-1.json"), JSON.stringify({
          finalDisplayedUrl: args.url, categories: { accessibility: { score: 1 } },
        }));
        return { exitCode: 0 };
      },
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result.manifest.stageErrors));
  assert.deepEqual(visits, result.manifest.records.map((row) => row.actualUrl));
  assert.deepEqual(result.manifest.records.map((row) => row.renderedTextLength), [11, 0, 0, 0, 0]);
  assert.doesNotMatch(JSON.stringify(result.manifest), /Hello world/);
  const verdict = await evaluateEvidence({
    evidenceDir: evidenceRoot, uploadSucceeded: true, artifactId: "90012",
    expectedManifestSha256: result.manifestSha256, expectedRunId: "55004",
    expectedAttempt: 1, expectedHeadSha: commitSha, expectedUrls: urls,
  });
  assert.equal(verdict.passed, false);
  assert.equal(verdict.failureCode, VERIFY_ERROR_CODES.E_EMPTY_RENDERED_APP);
  assert.deepEqual(verdict.urlResults.map((row) => row.passed), [true, false, true, true, false]);
  assert.deepEqual(result.manifest.records.map((row) => row.hasVisibleNonText), [false, false, true, true, false]);
});

test("A11Y-1.5: reject scanner navigation drift and missing final URLs in every report", async (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(workspaceDir);
  const transport = createInMemoryHttpTransport((_req, res) => res.end("ok"), "127.0.0.1", 45125);
  t.after(() => transport.close());
  const paths = ["/primary", "/extra", "/lighthouse", "/missing-axe", "/missing-lh", "/drift"];
  const result = await runCapture({
    config: {
      ui: true, build: "npm run build", preview: "npm run preview",
      urls: paths.map((p) => `http://localhost:4173${p}`),
      waitOnTimeoutMs: 500,
      viewport: { width: 1280, height: 720 },
    },
    evidenceRoot: path.join(root, "evidence"),
    workspaceDir,
    copyWorkspace: false,
    port: 45125,
    runId: "55003",
    attempt: 1,
    commitSha: "3".repeat(40),
    tools: { ...makePinnedTestBinaries(root), axeCliVersion: "4.10.2", axeCoreVersion: "4.10.2", lhciCliVersion: "0.15.1" },
    httpRequest: transport.httpRequest,
    containerRunner: {
      start: async () => ({ containerId: "cid-55003" }),
      inspect: async () => ({ running: true }),
      logs: async () => "",
      remove: async () => {},
    },
    scannerRunner: {
      runAxe: async ({ args }) => {
        let url = args.url;
        if (url.endsWith("/primary")) url = "https://outside.invalid/";
        if (url.endsWith("/extra") && args.rules) url = "http://127.0.0.1:45126/extra";
        if (url.endsWith("/missing-axe")) url = undefined;
        fs.writeFileSync(path.join(args.dir, args.save), JSON.stringify([{ url, violations: [] }]));
        return { exitCode: 0, renderedTextLength: 18 };
      },
      runLighthouse: async ({ args, cwd }) => {
        let finalDisplayedUrl = args.url;
        if (args.url.endsWith("/lighthouse")) finalDisplayedUrl = "http://localhost:45125/lighthouse";
        if (args.url.endsWith("/missing-lh")) finalDisplayedUrl = undefined;
        if (args.url.endsWith("/drift")) finalDisplayedUrl += "?different";
        const dir = path.join(cwd, ".lighthouseci");
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "lhr-1.json"), JSON.stringify({
          requestedUrl: args.url, finalDisplayedUrl, categories: { accessibility: { score: 1 } },
        }));
        return { exitCode: 0 };
      },
    },
  });
  assert.equal(result.manifest.records.length, paths.length);
  for (const record of result.manifest.records) {
    assert.equal(record.toolError, true, record.declaredUrl);
    assert.match(record.toolErrorReason, /scanner URL/i);
  }
  assert.equal(result.ok, false);
});

test("A11Y-10.1 / A11Y-10.2 / A11Y-2.4: Lighthouse runtimeError, failed scanner exit without retry, and early readiness failure write stage-errors.log + manifestSha256", async (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const evidenceRoot1 = path.join(root, "evidence-lh-err");
  const evidenceRoot2 = path.join(root, "evidence-ready-fail");
  fs.mkdirSync(workspaceDir, { recursive: true });
  const pinnedTools = makePinnedTestBinaries(root);

  const transportOk = createInMemoryHttpTransport((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  }, "127.0.0.1", 45124);
  t.after(() => transportOk.close());

  let lhAttempts = 0;
  const lhFailureRes = await runCapture({
    config: {
      ui: true,
      build: "npm run build",
      preview: "npm run preview -- --port 4173",
      urls: ["http://localhost:4173/"],
      waitOn: null,
      waitOnTimeoutMs: 500,
      viewport: { width: 1280, height: 720 },
      startingState: null,
    },
    evidenceRoot: evidenceRoot1,
    workspaceDir,
    copyWorkspace: false,
    port: 45124,
    runId: "55002",
    attempt: 1,
    commitSha: "2".repeat(40),
    image: "node:22.14.0-bookworm-slim",
    user: "1001:127",
    pollIntervalMs: 5,
    sleepFn: async () => {},
    tools: {
      axeCliVersion: "4.14.0",
      axeCoreVersion: "4.14.0",
      lhciCliVersion: "0.15.1",
      ...pinnedTools,
    },
    httpRequest: transportOk.httpRequest,
    containerRunner: {
      start: async () => ({ containerId: "cid-1" }),
      inspect: async () => ({ running: true, exitCode: null }),
      logs: async () => "",
      remove: async () => {},
    },
    scannerRunner: {
      runAxe: async ({ args }) => {
        const outPath = path.join(args.dir, args.save);
        fs.writeFileSync(outPath, JSON.stringify([{ url: args.url, violations: [] }]), "utf8");
        return { exitCode: 0, renderedTextLength: 18, stdout: "", stderr: "" };
      },
      runLighthouse: async ({ args, cwd }) => {
        lhAttempts += 1;
        const lhDir = path.join(cwd, ".lighthouseci");
        fs.mkdirSync(lhDir, { recursive: true });
        fs.writeFileSync(
          path.join(lhDir, "lhr-1.json"),
          JSON.stringify({
            runtimeError: { code: "NO_FCP", message: "The page did not paint" },
            categories: { accessibility: { score: null } },
          }),
          "utf8",
        );
        return { exitCode: 1, stdout: "", stderr: "NO_FCP runtimeError" };
      },
    },
  });

  assert.equal(lhAttempts, 1, "A11Y-2.4: must never silently retry failed scanner runs");
  assert.equal(lhFailureRes.ok, false);
  assert.equal(lhFailureRes.manifest.toolError, true);
  assert.equal(lhFailureRes.manifest.records[0].toolError, true);
  assert.equal(lhFailureRes.manifest.records[0].lighthouseExitCode, 1);
  assert.equal(fs.existsSync(path.join(evidenceRoot1, "stage-errors.log")), true);
  assert.equal(lhFailureRes.manifestSha256, sha256File(lhFailureRes.manifestPath));

  // Early readiness / container exit failure -> stage-errors.log + manifest.json + manifestSha256 still produced
  const earlyFailRes = await runCapture({
    config: {
      ui: true,
      build: "npm run build",
      preview: "npm run preview -- --port 4173",
      urls: ["http://localhost:4173/"],
      waitOn: "http://localhost:4173/healthz",
      waitOnTimeoutMs: 500,
      viewport: { width: 1280, height: 720 },
      startingState: null,
    },
    evidenceRoot: evidenceRoot2,
    workspaceDir,
    copyWorkspace: false,
    port: 45125,
    runId: "55003",
    attempt: 2,
    commitSha: "3".repeat(40),
    image: "node:22.14.0-bookworm-slim",
    user: "1001:127",
    pollIntervalMs: 5,
    sleepFn: async () => {},
    tools: {
      axeCliVersion: "4.14.0",
      axeCoreVersion: "4.14.0",
      lhciCliVersion: "0.15.1",
      ...pinnedTools,
    },
    httpRequest: transportOk.httpRequest, // refuses 45125
    containerRunner: {
      start: async () => ({ containerId: "cid-2" }),
      inspect: async () => ({ running: false, exitCode: 2 }),
      logs: async () => "build failed: missing module\n",
      remove: async () => {},
    },
    scannerRunner: {
      runAxe: async () => {
        throw new Error("scanner must not run when container exited");
      },
      runLighthouse: async () => {
        throw new Error("scanner must not run when container exited");
      },
    },
  });

  assert.equal(earlyFailRes.ok, false);
  assert.equal(earlyFailRes.manifest.status, "failed");
  assert.equal(earlyFailRes.manifest.toolError, true);
  assert.equal(earlyFailRes.uploadMetadata.ifCondition, "always()");
  assert.equal(earlyFailRes.uploadMetadata.ifNoFilesFound, "error");
  assert.equal(earlyFailRes.manifestSha256, sha256File(earlyFailRes.manifestPath));
  const stageLog = fs.readFileSync(path.join(evidenceRoot2, "stage-errors.log"), "utf8");
  assert.match(stageLog, /missing module/);
});
