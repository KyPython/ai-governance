/**
 * Accessibility enforcement — collision-free per-URL evidence custody,
 * failed-stage diagnostics, SHA-256 manifest hashing, and upload contract metadata.
 *
 * Pure ESM, zero external dependencies (Node 22 built-ins only).
 * Implements A11Y-10.1, A11Y-10.2, and A11Y-10.4.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { validateLocalUrl } from "./url-validate.js";

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export const EVIDENCE_SCHEMA_VERSION = "a11y-evidence/v1";
export const DEFAULT_RETENTION_DAYS = 14;

/**
 * Exact per-URL evidence fields required by A11Y-10.1.
 */
export const REQUIRED_URL_EVIDENCE_FIELDS = Object.freeze([
  "urlSlug",
  "declaredUrl",
  "actualUrl",
  "readinessStatus",
  "readinessCondition",
  "readinessPollOutcome",
  "renderedTextLength",
  "hasVisibleNonText",
  "rawAxeReportPath",
  "rawAxeReportSha256",
  "rawLighthouseReportPath",
  "rawLighthouseReportSha256",
  "axeExitCode",
  "lighthouseExitCode",
  "axeStdout",
  "axeStderr",
  "lighthouseStdout",
  "lighthouseStderr",
  "commitSha",
  "runId",
  "attempt",
  "timestamp",
  "axeCliVersion",
  "axeCoreVersion",
  "lhciCliVersion",
  "browserName",
  "browserVersion",
  "browserSha256",
  "driverVersion",
  "driverSha256",
  "viewport",
  "emulation",
  "startingState",
  "toolError",
]);

/**
 * Resolve a path through its deepest existing ancestor using `fs.realpathSync`,
 * rejecting if the target path itself (or existing components created under a root) is a symlink.
 *
 * @param {string} targetPath
 * @returns {string}
 */
function resolveRealishPath(targetPath) {
  if (typeof targetPath !== "string" || targetPath.trim() === "" || targetPath.includes("\0")) {
    throw new Error("Path must be a non-empty string without null bytes");
  }
  const abs = path.resolve(targetPath);
  const tail = [];
  let cursor = abs;

  while (true) {
    try {
      const stat = fs.lstatSync(cursor);
      if (tail.length === 0 && stat.isSymbolicLink()) {
        throw new Error(`Refusing symlink path '${targetPath}'`);
      }
      const realBase = fs.realpathSync(cursor);
      return tail.length === 0 ? realBase : path.join(realBase, ...tail.reverse());
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Return true if `candidate` is identical to or strictly inside `base`.
 *
 * @param {string} base
 * @param {string} candidate
 * @returns {boolean}
 */
export function isSameOrInside(base, candidate) {
  const rel = path.relative(base, candidate);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Ensure `dirPath` exists as a real non-symlink directory, verifying every existing segment
 * starting from `rootBoundary`.
 *
 * @param {string} rootBoundary
 * @param {string[]} segments
 * @returns {string}
 */
function ensureSubdirsSafe(rootBoundary, segments = []) {
  try {
    const rootStat = fs.lstatSync(rootBoundary);
    if (rootStat.isSymbolicLink()) {
      throw new Error(`Refusing symlink evidence directory '${rootBoundary}'`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`Evidence path '${rootBoundary}' exists and is not a directory`);
    }
  } catch (err) {
    if (err?.code === "ENOENT") {
      fs.mkdirSync(rootBoundary, { recursive: true, mode: 0o700 });
    } else {
      throw err;
    }
  }

  let current = rootBoundary;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !SAFE_SEGMENT_RE.test(seg)) {
      throw new Error(`Unsafe directory segment '${seg}'`);
    }
    current = path.join(current, seg);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing symlink evidence subdirectory '${current}'`);
      }
      if (!stat.isDirectory()) {
        throw new Error(`Expected directory at '${current}'`);
      }
    } catch (err) {
      if (err?.code === "ENOENT") {
        fs.mkdirSync(current, { mode: 0o700 });
      } else {
        throw err;
      }
    }
  }

  return current;
}

/**
 * Validate that `evidenceRoot` is non-symlinked and strictly outside the PR workspace
 * and trusted gate checkout directory (A11Y-1.8, A11Y-10.1).
 *
 * @param {string} evidenceRoot
 * @param {{ workspaceDir?: string | null, gateDir?: string | null }} [options]
 * @returns {string}
 */
export function assertSafeEvidenceRoot(evidenceRoot, options = {}) {
  if (typeof evidenceRoot !== "string" || evidenceRoot.trim() === "") {
    throw new Error("evidenceRoot must be a non-empty path");
  }
  const absEvidence = path.resolve(evidenceRoot);
  try {
    const stat = fs.lstatSync(absEvidence);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink evidenceRoot '${evidenceRoot}'`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`evidenceRoot '${evidenceRoot}' exists and is not a directory`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }

  const realEvidence = resolveRealishPath(absEvidence);
  const workspaceCandidate = options?.workspaceDir ?? process.env.GITHUB_WORKSPACE ?? null;
  if (workspaceCandidate) {
    const realWorkspace = resolveRealishPath(workspaceCandidate);
    if (isSameOrInside(realWorkspace, realEvidence) || isSameOrInside(realEvidence, realWorkspace)) {
      throw new Error(
        `evidenceRoot '${evidenceRoot}' must remain outside PR workspace '${workspaceCandidate}'`,
      );
    }
  }

  const gateCandidate = options?.gateDir ?? null;
  if (gateCandidate) {
    const realGate = resolveRealishPath(gateCandidate);
    if (isSameOrInside(realGate, realEvidence) || isSameOrInside(realEvidence, realGate)) {
      throw new Error(
        `evidenceRoot '${evidenceRoot}' must remain outside trusted gate directory '${gateCandidate}'`,
      );
    }
  }

  return absEvidence;
}

/**
 * Validate `runId` and `attempt` for collision-free run directories (`<run-id>-<attempt>`).
 *
 * @param {string | number} runId
 * @param {string | number} attempt
 * @returns {{ runId: string, attempt: number, runAttemptTag: string }}
 */
function normalizeRunAndAttempt(runId, attempt) {
  const runIdStr = typeof runId === "number" ? String(runId) : typeof runId === "string" ? runId.trim() : "";
  if (
    !runIdStr ||
    runIdStr === "." ||
    runIdStr === ".." ||
    !SAFE_SEGMENT_RE.test(runIdStr)
  ) {
    throw new Error(`Invalid runId '${String(runId)}'`);
  }

  const attemptNum =
    typeof attempt === "number"
      ? attempt
      : typeof attempt === "string" && /^\d+$/.test(attempt.trim())
        ? Number(attempt.trim())
        : NaN;
  if (!Number.isInteger(attemptNum) || attemptNum < 1) {
    throw new Error(`Invalid attempt '${String(attempt)}'; expected positive integer`);
  }

  return {
    runId: runIdStr,
    attempt: attemptNum,
    runAttemptTag: `${runIdStr}-${attemptNum}`,
  };
}

/**
 * Create a deterministic, collision-free, traversal-safe directory slug for a local target URL.
 * Combines a readable sanitized prefix with a 12-hex-char SHA-256 suffix of the normalized URL.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function createUrlSlug(rawUrl) {
  const normalized = validateLocalUrl(rawUrl);
  const parsed = new URL(normalized);
  const descriptor = `${parsed.pathname}${parsed.search}${parsed.hash}`.replace(/^\//, "");
  const cleaned = descriptor
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 48)
    .replace(/[._-]+$/g, "");
  const prefix = cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "root";
  const digest = crypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 12);
  return `${prefix}-${digest}`;
}

/**
 * Resolve and safely create `<evidenceRoot>/<url-slug>/<run-id>-<attempt>/` outside the workspace.
 *
 * @param {{
 *   evidenceRoot: string,
 *   url: string,
 *   runId: string | number,
 *   attempt: string | number,
 *   workspaceDir?: string | null,
 *   gateDir?: string | null
 * }} params
 * @returns {{
 *   evidenceRoot: string,
 *   slug: string,
 *   runId: string,
 *   attempt: number,
 *   runAttemptDir: string,
 *   relDir: string,
 *   absDir: string
 * }}
 */
export function resolveUrlEvidenceDir({
  evidenceRoot,
  url,
  runId,
  attempt,
  workspaceDir = null,
  gateDir = null,
}) {
  const safeRoot = assertSafeEvidenceRoot(evidenceRoot, { workspaceDir, gateDir });
  const slug = createUrlSlug(url);
  const { runId: normRunId, attempt: normAttempt, runAttemptTag } = normalizeRunAndAttempt(runId, attempt);

  const absDir = ensureSubdirsSafe(safeRoot, [slug, runAttemptTag]);
  const relFromRoot = path.relative(resolveRealishPath(safeRoot), resolveRealishPath(absDir));
  if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    throw new Error("Resolved URL evidence directory escaped evidenceRoot");
  }

  return {
    evidenceRoot: safeRoot,
    slug,
    runId: normRunId,
    attempt: normAttempt,
    runAttemptDir: runAttemptTag,
    relDir: `${slug}/${runAttemptTag}`,
    absDir,
  };
}

/**
 * Compute lowercase hex SHA-256 of string or Buffer bytes.
 *
 * @param {string | Buffer | Uint8Array} data
 * @returns {string}
 */
export function sha256Bytes(data) {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Read a regular non-symlink file safely (`O_NOFOLLOW`) and return its Buffer bytes.
 *
 * @param {string} filePath
 * @returns {Buffer}
 */
export function readRegularFileSafe(filePath) {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    throw new Error("File path must be a non-empty string");
  }
  const abs = path.resolve(filePath);
  const stat = fs.lstatSync(abs);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlink file '${filePath}'`);
  }
  if (!stat.isFile()) {
    throw new Error(`Expected regular file at '${filePath}'`);
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(abs, flags);
    const chunks = [];
    const buf = Buffer.allocUnsafe(65536);
    while (true) {
      const readBytes = fs.readSync(fd, buf, 0, buf.length, null);
      if (readBytes === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, readBytes)));
    }
    return Buffer.concat(chunks);
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw new Error(`Refusing symlink file '${filePath}'`);
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/**
 * Compute lowercase hex SHA-256 digest of a regular non-symlink file.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function sha256File(filePath) {
  return sha256Bytes(readRegularFileSafe(filePath));
}

/**
 * Write or append to a file without following symlinks (`lstatSync` + `O_NOFOLLOW`).
 *
 * @param {string} filePath
 * @param {string | Buffer | Uint8Array} data
 * @param {{ append?: boolean }} [options]
 */
export function writeRegularFileSafe(filePath, data, { append = false } = {}) {
  const abs = path.resolve(filePath);
  try {
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink '${filePath}'`);
    }
    if (!stat.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file '${filePath}'`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }

  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    (append ? fs.constants.O_APPEND : fs.constants.O_TRUNC) |
    (fs.constants.O_NOFOLLOW || 0);

  let fd;
  try {
    fd = fs.openSync(abs, flags, 0o600);
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw new Error(`Refusing to write through symlink '${filePath}'`);
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/**
 * Store or verify a raw scanner report inside `<evidenceRoot>/<url-slug>/<run-id>-<attempt>/`
 * and return its portable relative path + SHA-256 digest.
 *
 * @param {{
 *   dirInfo: ReturnType<typeof resolveUrlEvidenceDir>,
 *   defaultFileName: string,
 *   reportBytes?: string | Buffer | Uint8Array | null,
 *   reportFile?: string | null,
 *   hashFiles?: boolean
 * }} params
 * @returns {{ relPath: string | null, sha256: string | null }}
 */
function persistOrVerifyRawReport({
  dirInfo,
  defaultFileName,
  reportBytes = null,
  reportFile = null,
  hashFiles = true,
}) {
  if (reportBytes !== null && reportBytes !== undefined) {
    const targetAbs = path.join(dirInfo.absDir, defaultFileName);
    writeRegularFileSafe(targetAbs, reportBytes);
    const relPath = `${dirInfo.relDir}/${defaultFileName}`;
    return {
      relPath,
      sha256: hashFiles ? sha256File(targetAbs) : null,
    };
  }

  if (reportFile !== null && reportFile !== undefined) {
    const absFile = path.resolve(reportFile);
    const lstat = fs.lstatSync(absFile);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Refusing symlink raw report file '${reportFile}'`);
    }
    const realDir = fs.realpathSync(dirInfo.absDir);
    const realFile = fs.realpathSync(absFile);
    const rel = path.relative(realDir, realFile);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw new Error(
        `Raw report file '${reportFile}' must reside directly inside '${dirInfo.absDir}'`,
      );
    }
    return {
      relPath: `${dirInfo.relDir}/${rel}`,
      sha256: hashFiles ? sha256File(absFile) : null,
    };
  }

  return { relPath: null, sha256: null };
}

/**
 * Record full A11Y-10.1 evidence for one declared target URL inside its collision-free
 * `<evidenceRoot>/<url-slug>/<run-id>-<attempt>/` directory.
 *
 * @param {Record<string, unknown>} params
 */
export function recordUrlEvidence(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new TypeError("recordUrlEvidence params must be a plain object");
  }
  const {
    evidenceRoot,
    workspaceDir = null,
    gateDir = null,
    runId,
    attempt,
    commitSha,
    timestamp = new Date().toISOString(),
    declaredUrl,
    actualUrl = null,
    targetUrl = null,
    readinessStatus = null,
    readinessCondition = null,
    readinessPollOutcome = "not-run",
    renderedTextLength = null,
    hasVisibleNonText = false,
    rawAxeReportBytes = null,
    rawAxeReportFile = null,
    rawLighthouseReportBytes = null,
    rawLighthouseReportFile = null,
    axeExitCode = null,
    lighthouseExitCode = null,
    axeStdout = "",
    axeStderr = "",
    lighthouseStdout = "",
    lighthouseStderr = "",
    axeCliVersion = null,
    axeCoreVersion = null,
    lhciCliVersion = null,
    browserName = null,
    browserVersion = null,
    browserSha256 = null,
    driverVersion = null,
    driverSha256 = null,
    viewport = { width: 1280, height: 720 },
    emulation = null,
    startingState = null,
    toolError = false,
    toolErrorReason = null,
    hashFiles = true,
  } = params;

  if (typeof commitSha !== "string" || commitSha.trim() === "") {
    throw new Error("commitSha must be a non-empty string");
  }
  if (typeof timestamp !== "string" || timestamp.trim() === "") {
    throw new Error("timestamp must be a non-empty ISO timestamp string");
  }
  if (typeof toolError !== "boolean") {
    throw new TypeError("toolError must be a boolean");
  }

  const normalizedDeclaredUrl = validateLocalUrl(declaredUrl);
  const normalizedActualUrl = actualUrl === null || actualUrl === undefined
    ? null
    : validateLocalUrl(actualUrl);

  const dirInfo = resolveUrlEvidenceDir({
    evidenceRoot,
    url: normalizedDeclaredUrl,
    runId,
    attempt,
    workspaceDir,
    gateDir,
  });

  const axeStored = persistOrVerifyRawReport({
    dirInfo,
    defaultFileName: "axe-report.json",
    reportBytes: rawAxeReportBytes,
    reportFile: rawAxeReportFile,
    hashFiles,
  });
  const lhStored = persistOrVerifyRawReport({
    dirInfo,
    defaultFileName: "lighthouse-report.json",
    reportBytes: rawLighthouseReportBytes,
    reportFile: rawLighthouseReportFile,
    hashFiles,
  });

  return {
    urlSlug: dirInfo.slug,
    runAttemptDir: dirInfo.relDir,
    declaredUrl: normalizedDeclaredUrl,
    actualUrl: normalizedActualUrl,
    targetUrl: targetUrl ?? null,
    readinessStatus: readinessStatus ?? null,
    readinessCondition: readinessCondition ?? null,
    readinessPollOutcome: String(readinessPollOutcome || "not-run"),
    renderedTextLength,
    hasVisibleNonText: hasVisibleNonText === true,
    rawAxeReportPath: axeStored.relPath,
    rawAxeReportSha256: axeStored.sha256,
    rawLighthouseReportPath: lhStored.relPath,
    rawLighthouseReportSha256: lhStored.sha256,
    axeExitCode: axeExitCode ?? null,
    lighthouseExitCode: lighthouseExitCode ?? null,
    axeStdout: String(axeStdout ?? ""),
    axeStderr: String(axeStderr ?? ""),
    lighthouseStdout: String(lighthouseStdout ?? ""),
    lighthouseStderr: String(lighthouseStderr ?? ""),
    commitSha: commitSha.trim(),
    runId: dirInfo.runId,
    attempt: dirInfo.attempt,
    timestamp,
    axeCliVersion: axeCliVersion ?? null,
    axeCoreVersion: axeCoreVersion ?? null,
    lhciCliVersion: lhciCliVersion ?? null,
    browserName: browserName ?? null,
    browserVersion: browserVersion ?? null,
    browserSha256: browserSha256 ?? null,
    driverVersion: driverVersion ?? null,
    driverSha256: driverSha256 ?? null,
    viewport,
    emulation: emulation ?? null,
    startingState: startingState ?? null,
    toolError,
    toolErrorReason: toolErrorReason ?? null,
  };
}

/**
 * Append a structured diagnostic entry to `<evidenceRoot>/stage-errors.log`
 * without following symlinks (A11Y-10.1, A11Y-10.2).
 *
 * @param {{
 *   evidenceRoot: string,
 *   stage: string,
 *   message: string,
 *   url?: string | null,
 *   exitCode?: number | null,
 *   stdout?: string,
 *   stderr?: string,
 *   timestamp?: string,
 *   workspaceDir?: string | null,
 *   gateDir?: string | null
 * }} params
 */
export function appendStageError({
  evidenceRoot,
  stage,
  message,
  url = null,
  exitCode = null,
  stdout = "",
  stderr = "",
  timestamp = new Date().toISOString(),
  workspaceDir = null,
  gateDir = null,
}) {
  if (typeof stage !== "string" || stage.trim() === "") {
    throw new Error("stage must be a non-empty string");
  }
  if (typeof message !== "string" || message.trim() === "") {
    throw new Error("message must be a non-empty string");
  }
  const safeRoot = assertSafeEvidenceRoot(evidenceRoot, { workspaceDir, gateDir });
  ensureSubdirsSafe(safeRoot, []);

  const entry = {
    stage: stage.trim(),
    url: url ?? null,
    message: message.trim(),
    exitCode: exitCode ?? null,
    stdout: String(stdout ?? ""),
    stderr: String(stderr ?? ""),
    timestamp,
  };

  const lines = [
    `${entry.timestamp} [${entry.stage}]${entry.url ? ` url=${entry.url}` : ""}${entry.exitCode !== null ? ` exit=${entry.exitCode}` : ""}: ${entry.message}`,
  ];
  if (entry.stdout.trim()) {
    lines.push(`  stdout: ${entry.stdout.trim()}`);
  }
  if (entry.stderr.trim()) {
    lines.push(`  stderr: ${entry.stderr.trim()}`);
  }

  const logPath = path.join(safeRoot, "stage-errors.log");
  writeRegularFileSafe(logPath, `${lines.join("\n")}\n`, { append: true });
  return entry;
}

/**
 * Build the A11Y-10.2 `upload-artifact` contract metadata (`if: always()`,
 * `if-no-files-found: error`, immutable outputs).
 *
 * @param {{
 *   runId: string | number,
 *   attempt: string | number,
 *   manifestSha256: string,
 *   evidenceRoot: string,
 *   retentionDays?: number
 * }} params
 */
export function buildUploadArtifactMetadata({
  runId,
  attempt,
  manifestSha256,
  evidenceRoot,
  retentionDays = DEFAULT_RETENTION_DAYS,
}) {
  const norm = normalizeRunAndAttempt(runId, attempt);
  if (typeof manifestSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(manifestSha256)) {
    throw new Error("manifestSha256 must be a 64-char hex SHA-256 string");
  }
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new Error("retentionDays must be a positive integer");
  }

  const artifactName = `a11y-evidence-${norm.runId}-${norm.attempt}`;
  const normalizedSha = manifestSha256.toLowerCase();

  return {
    ifCondition: "always()",
    ifNoFilesFound: "error",
    retentionDays,
    artifactName,
    path: path.resolve(evidenceRoot),
    runId: norm.runId,
    runAttempt: String(norm.attempt),
    manifestSha256: normalizedSha,
    outputs: {
      artifactIdOutputName: "artifact-id",
      artifactName,
      manifestSha256: normalizedSha,
      runId: norm.runId,
      runAttempt: String(norm.attempt),
    },
    requiredOutputKeys: [
      "artifact-id",
      "artifact-name",
      "manifest-sha256",
      "run-id",
      "run-attempt",
    ],
  };
}

/**
 * Resolve a relative report path inside `evidenceRoot` safely without traversal or symlinks,
 * then compute its SHA-256 digest from disk.
 *
 * @param {string} safeRoot
 * @param {string} relPath
 * @returns {string}
 */
function hashEvidenceRelativeFile(safeRoot, relPath) {
  if (
    typeof relPath !== "string" ||
    relPath.trim() === "" ||
    path.isAbsolute(relPath) ||
    relPath.includes("\\") ||
    relPath.includes("\0")
  ) {
    throw new Error(`Invalid relative evidence file path '${String(relPath)}'`);
  }
  const segments = relPath.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw new Error(`Unsafe traversal in evidence file path '${relPath}'`);
  }
  const absTarget = path.resolve(safeRoot, ...segments);
  const realRoot = fs.realpathSync(safeRoot);
  const lstat = fs.lstatSync(absTarget);
  if (lstat.isSymbolicLink()) {
    throw new Error(`Refusing symlink evidence file '${relPath}'`);
  }
  const realTarget = fs.realpathSync(absTarget);
  const rel = path.relative(realRoot, realTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Evidence file '${relPath}' escaped evidenceRoot`);
  }
  return sha256File(absTarget);
}

/**
 * Hash all raw reports on disk (AFTER container cleanup in A11Y-1.8), write
 * `<evidenceRoot>/manifest.json`, compute `manifestSha256`, and return A11Y-10.2
 * upload metadata even when capture stopped early with stage errors.
 *
 * @param {{
 *   evidenceRoot: string,
 *   runId: string | number,
 *   attempt: string | number,
 *   commitSha: string,
 *   timestamp?: string,
 *   records?: Array<Record<string, unknown>>,
 *   stageErrors?: Array<Record<string, unknown>>,
 *   toolVersions?: Record<string, unknown> | null,
 *   workspaceDir?: string | null,
 *   gateDir?: string | null,
 *   retentionDays?: number
 * }} params
 */
export function finalizeEvidenceManifest({
  evidenceRoot,
  runId,
  attempt,
  commitSha,
  timestamp = new Date().toISOString(),
  records = [],
  stageErrors = [],
  toolVersions = null,
  workspaceDir = null,
  gateDir = null,
  retentionDays = DEFAULT_RETENTION_DAYS,
}) {
  const safeRoot = assertSafeEvidenceRoot(evidenceRoot, { workspaceDir, gateDir });
  ensureSubdirsSafe(safeRoot, []);
  const norm = normalizeRunAndAttempt(runId, attempt);

  if (typeof commitSha !== "string" || commitSha.trim() === "") {
    throw new Error("commitSha must be a non-empty string");
  }
  if (!Array.isArray(records)) {
    throw new TypeError("records must be an array");
  }
  if (!Array.isArray(stageErrors)) {
    throw new TypeError("stageErrors must be an array");
  }

  const finalizedRecords = records.map((rec) => {
    const copy = { ...rec };

    if (copy.rawAxeReportPath !== null && copy.rawAxeReportPath !== undefined) {
      copy.rawAxeReportSha256 = hashEvidenceRelativeFile(safeRoot, copy.rawAxeReportPath);
    } else if (!copy.toolError) {
      throw new Error(`Record for '${copy.declaredUrl}' has toolError=false without rawAxeReportPath`);
    } else {
      copy.rawAxeReportPath = null;
      copy.rawAxeReportSha256 = null;
    }

    if (copy.rawLighthouseReportPath !== null && copy.rawLighthouseReportPath !== undefined) {
      copy.rawLighthouseReportSha256 = hashEvidenceRelativeFile(safeRoot, copy.rawLighthouseReportPath);
    } else if (!copy.toolError) {
      throw new Error(
        `Record for '${copy.declaredUrl}' has toolError=false without rawLighthouseReportPath`,
      );
    } else {
      copy.rawLighthouseReportPath = null;
      copy.rawLighthouseReportSha256 = null;
    }

    return copy;
  });

  const stageLogAbs = path.join(safeRoot, "stage-errors.log");
  let stageErrorsLogPath = null;
  let stageErrorsLogSha256 = null;
  if (fs.existsSync(stageLogAbs)) {
    stageErrorsLogPath = "stage-errors.log";
    stageErrorsLogSha256 = hashEvidenceRelativeFile(safeRoot, "stage-errors.log");
  }

  const hasToolError =
    stageErrors.length > 0 || finalizedRecords.some((rec) => rec.toolError === true);
  const status = hasToolError || finalizedRecords.length === 0 ? "failed" : "complete";
  const artifactName = `a11y-evidence-${norm.runId}-${norm.attempt}`;

  const manifest = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    runId: norm.runId,
    attempt: norm.attempt,
    commitSha: commitSha.trim(),
    timestamp,
    artifactName,
    status,
    toolError: hasToolError,
    stageErrorsLogPath,
    stageErrorsLogSha256,
    stageErrors,
    toolVersions,
    uploadContract: {
      ifCondition: "always()",
      ifNoFilesFound: "error",
      retentionDays,
      artifactName,
      expectedOutputs: [
        "artifact-id",
        "artifact-name",
        "manifest-sha256",
        "run-id",
        "run-attempt",
      ],
    },
    records: finalizedRecords,
  };

  const manifestPath = path.join(safeRoot, "manifest.json");
  writeRegularFileSafe(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const manifestSha256 = sha256File(manifestPath);

  const uploadMetadata = buildUploadArtifactMetadata({
    runId: norm.runId,
    attempt: norm.attempt,
    manifestSha256,
    evidenceRoot: safeRoot,
    retentionDays,
  });

  return {
    manifestPath,
    manifestSha256,
    manifest,
    stageErrorsLogPath: stageErrorsLogPath ? stageLogAbs : null,
    uploadMetadata,
  };
}

/**
 * Format a single `$GITHUB_OUTPUT` entry using CSPRNG heredoc delimiters when multiline.
 *
 * @param {string} key
 * @param {unknown} value
 * @returns {string}
 */
function formatGithubOutputLine(key, value) {
  const normalized = String(value ?? "").replace(/\r\n?/g, "\n");
  if (!normalized.includes("\n")) {
    return `${key}=${normalized}`;
  }
  let delimiter;
  do {
    delimiter = `ghadelimiter_${crypto.randomBytes(16).toString("hex")}`;
  } while (normalized.includes(delimiter));
  return `${key}<<${delimiter}\n${normalized}\n${delimiter}`;
}

/**
 * Format A11Y-10.2 capture step outputs for `$GITHUB_OUTPUT`.
 *
 * @param {{
 *   manifestSha256: string,
 *   uploadMetadata: ReturnType<typeof buildUploadArtifactMetadata>,
 *   status: string,
 *   stageErrorsCount?: number
 * }} params
 * @returns {string}
 */
export function formatEvidenceGithubOutputs({
  manifestSha256,
  uploadMetadata,
  status,
  stageErrorsCount = 0,
}) {
  const lines = [
    formatGithubOutputLine("artifact-name", uploadMetadata.artifactName),
    formatGithubOutputLine("manifest-sha256", manifestSha256),
    formatGithubOutputLine("run-id", uploadMetadata.runId),
    formatGithubOutputLine("run-attempt", uploadMetadata.runAttempt),
    formatGithubOutputLine("capture-status", status),
    formatGithubOutputLine("stage-errors-count", String(stageErrorsCount)),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Write `$GITHUB_OUTPUT` lines safely without following symlinks.
 *
 * @param {string} outputPath
 * @param {string} payload
 */
export function writeGithubOutputSafe(outputPath, payload) {
  const resolved = path.resolve(outputPath);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write GITHUB_OUTPUT through symlink '${outputPath}'`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  writeRegularFileSafe(resolved, payload, { append: true });
}
