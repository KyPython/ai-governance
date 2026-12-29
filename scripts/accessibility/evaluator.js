/**
 * Accessibility enforcement — independent trusted evidence evaluator (`evaluate` job)
 * and final `level-a` stage gate aggregator.
 *
 * Pure ESM, zero external dependencies (Node 22 built-ins only).
 * Implements A11Y-2.1, A11Y-2.2, A11Y-2.3, A11Y-10.3, A11Y-10.4, and A11Y-1.10.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateA11yConfig } from "./classify.js";
import {
  assertSafeEvidenceRoot,
  createUrlSlug,
  isSameOrInside,
  readRegularFileSafe,
  sha256Bytes,
  writeGithubOutputSafe,
} from "./evidence.js";
import { formatAnnotations, renderSummary } from "./summary.js";
import { normalizeTargetUrl } from "./url-validate.js";
import {
  LIGHTHOUSE_MIN_SCORE,
  applyWaivers,
  canonicalizeRuntimeUrl,
  evaluateLighthouseIndependent,
  loadBaseWaivers,
  validateWaivers,
} from "./waivers.js";

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const HEX_40_RE = /^[0-9a-f]{40}$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FAILED_POLL_OUTCOMES = new Set([
  "error",
  "http-error",
  "redirect-rejected",
  "timeout",
  "container-exited",
]);

export { LIGHTHOUSE_MIN_SCORE };

/**
 * Canonical fail-closed verification error codes (A11Y-10.3).
 */
export const VERIFY_ERROR_CODES = Object.freeze({
  E_CHECKOUT_FAILED: "E_CHECKOUT_FAILED",
  E_UPLOAD_FAILED: "E_UPLOAD_FAILED",
  E_MISSING_ARTIFACT_ID: "E_MISSING_ARTIFACT_ID",
  E_INVALID_HANDOFF: "E_INVALID_HANDOFF",
  E_MISSING_MANIFEST: "E_MISSING_MANIFEST",
  E_MANIFEST_DIGEST_MISMATCH: "E_MANIFEST_DIGEST_MISMATCH",
  E_CORRUPT_MANIFEST: "E_CORRUPT_MANIFEST",
  E_WRONG_ARTIFACT_IDENTITY: "E_WRONG_ARTIFACT_IDENTITY",
  E_SYMLINK_ESCAPE: "E_SYMLINK_ESCAPE",
  E_MISSING_URL_EVIDENCE: "E_MISSING_URL_EVIDENCE",
  E_REPORT_DIGEST_MISMATCH: "E_REPORT_DIGEST_MISMATCH",
  E_CORRUPT_REPORT: "E_CORRUPT_REPORT",
  E_HTTP_ERROR: "E_HTTP_ERROR",
  E_EMPTY_RENDERED_APP: "E_EMPTY_RENDERED_APP",
  E_SCANNER_FAILURE: "E_SCANNER_FAILURE",
  E_LIGHTHOUSE_RUNTIME_ERROR: "E_LIGHTHOUSE_RUNTIME_ERROR",
  E_LIGHTHOUSE_INVALID_SCORE: "E_LIGHTHOUSE_INVALID_SCORE",
  E_LIGHTHOUSE_THRESHOLD: "E_LIGHTHOUSE_THRESHOLD",
  E_AXE_VIOLATIONS: "E_AXE_VIOLATIONS",
  E_WAIVER_INVALID: "E_WAIVER_INVALID",
  E_STAGE_GATE_FAILED: "E_STAGE_GATE_FAILED",
});

const CUSTODY_CORRUPT_CODES = new Set([
  VERIFY_ERROR_CODES.E_MISSING_MANIFEST,
  VERIFY_ERROR_CODES.E_MANIFEST_DIGEST_MISMATCH,
  VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST,
  VERIFY_ERROR_CODES.E_WRONG_ARTIFACT_IDENTITY,
  VERIFY_ERROR_CODES.E_SYMLINK_ESCAPE,
  VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE,
  VERIFY_ERROR_CODES.E_REPORT_DIGEST_MISMATCH,
  VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
]);

/**
 * Error thrown by evaluator helpers on custody, handoff, or validation failure.
 */
export class EvaluatorError extends Error {
  /**
   * @param {string} message
   * @param {string} [code="E_CORRUPT_REPORT"]
   */
  constructor(message, code = VERIFY_ERROR_CODES.E_CORRUPT_REPORT) {
    super(message);
    this.name = "EvaluatorError";
    this.code = code;
  }
}

/**
 * Return true if `val` is a plain object (`Object.prototype` or `null` prototype).
 *
 * @param {unknown} val
 * @returns {val is Record<string, unknown>}
 */
function isPlainObject(val) {
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively reject forbidden prototype-pollution own properties in parsed JSON.
 *
 * @param {unknown} value
 * @param {string} label
 */
function assertNoForbiddenKeysDeep(value, label) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenKeysDeep(value[i], `${label}[${i}]`);
    }
    return;
  }
  if (!value || typeof value !== "object") {
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new EvaluatorError(
        `${label} contains forbidden key '${key}'`,
        VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST,
      );
    }
    assertNoForbiddenKeysDeep(value[key], `${label}.${key}`);
  }
}

/**
 * Compare two SHA-256 hex digests in constant time via `crypto.timingSafeEqual`.
 *
 * @param {unknown} actualHex
 * @param {unknown} expectedHex
 * @returns {boolean}
 */
function timingSafeEqualHex(actualHex, expectedHex) {
  if (
    typeof actualHex !== "string" ||
    typeof expectedHex !== "string" ||
    !HEX_64_RE.test(actualHex) ||
    !HEX_64_RE.test(expectedHex)
  ) {
    return false;
  }
  const a = Buffer.from(actualHex.toLowerCase(), "hex");
  const b = Buffer.from(expectedHex.toLowerCase(), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Read the first defined own property matching `keys` without traversing prototypes.
 *
 * @param {Record<string, unknown>} obj
 * @param {...string} keys
 * @returns {unknown}
 */
function ownProp(obj, ...keys) {
  for (const key of keys) {
    if (Object.hasOwn(obj, key) && obj[key] !== undefined) {
      return obj[key];
    }
  }
  return undefined;
}

/**
 * Parse JSON safely and reject prototype-pollution own keys anywhere in the parsed structure.
 *
 * @param {string} rawText
 * @param {string} label
 * @returns {unknown}
 */
function parseSafeJson(rawText, label) {
  const parsed = JSON.parse(rawText);
  assertNoForbiddenKeysDeep(parsed, label);
  return parsed;
}

/**
 * Normalize and validate a run identifier string (`runId`).
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeRunId(raw) {
  const rawStr =
    typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (!rawStr || rawStr === "." || rawStr === ".." || !SAFE_SEGMENT_RE.test(rawStr)) {
    return null;
  }
  return rawStr;
}

/**
 * Normalize a strict positive integer attempt number from number or digit string.
 *
 * @param {unknown} raw
 * @returns {number}
 */
function parsePositiveInteger(raw) {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 1 ? raw : NaN;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isInteger(n) && n >= 1 ? n : NaN;
  }
  return NaN;
}

/**
 * Look for text in serialized HTML, ignoring metadata and non-rendered content.
 * This is an emptiness check only. It never emits or sanitizes markup.
 *
 * @param {string} html
 * @returns {boolean}
 */
function isEmptyHtmlShell(html) {
  const ignored = new Set(["head", "title", "script", "style", "noscript", "template"]);
  const tag = /<(\/?)([a-z][\w:.-]*)(?=[\s/>])/iy;
  let hidden = null;
  let cursor = 0;
  while (cursor < html.length) {
    const start = html.indexOf("<", cursor);
    if (!hidden && html.slice(cursor, start < 0 ? html.length : start).trim()) return false;
    if (start < 0) break;
    if (!hidden && html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      if (end < 0) return true;
      cursor = end + 3;
      continue;
    }

    tag.lastIndex = start;
    const match = tag.exec(html);
    const name = match?.[2].toLowerCase();
    if (hidden && (name !== hidden || !match[1])) {
      // A less-than sign in a script is not necessarily the start of a tag.
      cursor = start + 1;
      continue;
    }
    if (hidden) hidden = null;
    else if (match && !match[1] && ignored.has(name)) hidden = name;

    // Attribute values may themselves contain '>'.
    let quote = null;
    cursor = start + 1;
    while (cursor < html.length) {
      const char = html[cursor++];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") quote = char;
      else if (char === ">") break;
    }
  }
  return true;
}

/**
 * Detect whether a manifest record or report payload indicates an empty rendered application (A11Y-10.3).
 *
 * @param {Record<string, unknown> | null | undefined} obj
 * @returns {string | null}
 */
function detectEmptyRenderedApp(obj) {
  if (!isPlainObject(obj)) {
    return null;
  }
  if (
    obj.emptyRenderedApp === true ||
    obj.emptyApp === true ||
    obj.renderedAppEmpty === true ||
    obj.emptyDom === true ||
    obj.renderedDomEmpty === true
  ) {
    return "Rendered application reported empty DOM/application sentinel";
  }
  for (const numericKey of ["domNodeCount", "renderedTextLength", "bodyTextLength"]) {
    if (numericKey === "renderedTextLength" && obj.renderedTextLength === 0 && obj.hasVisibleNonText === true) {
      continue;
    }
    if (Object.hasOwn(obj, numericKey) && typeof obj[numericKey] === "number" && obj[numericKey] <= 0) {
      return `Rendered application reported empty ${numericKey}=${obj[numericKey]}`;
    }
  }
  for (const textKey of ["renderedText", "bodyText", "domText"]) {
    if (Object.hasOwn(obj, textKey) && typeof obj[textKey] === "string" && obj[textKey].trim() === "") {
      return `Rendered application reported empty ${textKey}`;
    }
  }
  if (Object.hasOwn(obj, "renderedHtml") && typeof obj.renderedHtml === "string" && isEmptyHtmlShell(obj.renderedHtml)) {
    return "Rendered application HTML shell contains no rendered text";
  }
  return null;
}

/**
 * Normalize upstream stage diagnostics into `{ stage, message }[]` entries.
 *
 * @param {unknown} rawErrors
 * @returns {Array<{ stage: string, message: string }>}
 */
function normalizeStageErrorList(rawErrors) {
  if (!Array.isArray(rawErrors)) {
    return [];
  }
  const out = [];
  for (const entry of rawErrors) {
    if (typeof entry === "string") {
      const msg = entry.trim();
      if (msg) {
        out.push({ stage: "capture", message: msg });
      }
    } else if (isPlainObject(entry)) {
      const stage = typeof entry.stage === "string" && entry.stage.trim() ? entry.stage.trim() : "evaluate";
      const message =
        typeof entry.message === "string" && entry.message.trim()
          ? entry.message.trim()
          : "Unknown stage error";
      out.push({ stage, message });
    }
  }
  return out;
}

/**
 * Deduplicate `{ stage, message }` entries while preserving order.
 *
 * @param {Array<{ stage: string, message: string }>} entries
 * @returns {Array<{ stage: string, message: string }>}
 */
function dedupeStageErrors(entries) {
  const out = [];
  const seen = new Set();
  for (const err of entries) {
    const key = `${err.stage}\0${err.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(err);
    }
  }
  return out;
}

/**
 * Collect identity mismatches (`runId`, `attempt`, `headSha`/`commitSha`) shared between
 * `manifest.json` verification and per-URL record verification.
 *
 * @param {Record<string, unknown>} obj
 * @param {{ expectedRunId?: string, expectedAttempt?: number, expectedHeadSha?: string }} expected
 * @param {string} label
 * @param {{ requireFields?: boolean }} [options]
 * @returns {string[]}
 */
function collectIdentityMismatches(obj, expected, label, { requireFields = false } = {}) {
  const errs = [];
  const { expectedRunId, expectedAttempt, expectedHeadSha } = expected;

  if (expectedRunId !== undefined) {
    const hasRunId = Object.hasOwn(obj, "runId") && obj.runId !== undefined && obj.runId !== null;
    if (hasRunId || requireFields) {
      const actualRunId = normalizeRunId(obj.runId);
      if (actualRunId === null || actualRunId !== String(expectedRunId).trim()) {
        errs.push(`${label} runId '${String(obj.runId)}' does not match expected runId '${expectedRunId}'`);
      }
    }
  }

  if (expectedAttempt !== undefined) {
    const hasAttempt = Object.hasOwn(obj, "attempt") && obj.attempt !== undefined && obj.attempt !== null;
    if (hasAttempt || requireFields) {
      const actualAttempt = parsePositiveInteger(obj.attempt);
      if (!Number.isInteger(actualAttempt) || actualAttempt !== Number(expectedAttempt)) {
        errs.push(`${label} attempt '${String(obj.attempt)}' does not match expected attempt ${expectedAttempt}`);
      }
    }
  }

  if (expectedHeadSha !== undefined) {
    const normExpectedSha = String(expectedHeadSha).trim().toLowerCase();
    const hasHeadSha = Object.hasOwn(obj, "headSha") && obj.headSha !== undefined && obj.headSha !== null;
    const hasCommitSha = Object.hasOwn(obj, "commitSha") && obj.commitSha !== undefined && obj.commitSha !== null;
    if (!hasHeadSha && !hasCommitSha) {
      if (requireFields) {
        errs.push(`${label} is missing headSha / commitSha`);
      }
    } else {
      if (hasHeadSha && (typeof obj.headSha !== "string" || obj.headSha.trim().toLowerCase() !== normExpectedSha)) {
        errs.push(`${label} headSha '${String(obj.headSha)}' does not match expected headSha '${normExpectedSha}'`);
      }
      if (hasCommitSha && (typeof obj.commitSha !== "string" || obj.commitSha.trim().toLowerCase() !== normExpectedSha)) {
        errs.push(`${label} commitSha '${String(obj.commitSha)}' does not match expected headSha '${normExpectedSha}'`);
      }
    }
  }

  return errs;
}

/**
 * Read a relative file safely inside `evidenceDir`, validating every intermediate segment
 * against symlinks and path traversal before calling `readRegularFileSafe` (`O_NOFOLLOW`).
 *
 * @param {string} evidenceDir
 * @param {string} relPath
 * @param {{ workspaceDir?: string | null, gateDir?: string | null }} [options]
 * @returns {Buffer}
 */
function readEvidenceRelativeBytes(evidenceDir, relPath, options = {}) {
  if (
    typeof relPath !== "string" ||
    relPath.trim() === "" ||
    path.isAbsolute(relPath) ||
    relPath.includes("\\") ||
    relPath.includes("\0")
  ) {
    throw new EvaluatorError(
      `Invalid relative evidence path '${String(relPath)}'`,
      VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
    );
  }

  const absEvidence = path.resolve(evidenceDir);
  let rootStat;
  try {
    rootStat = fs.lstatSync(absEvidence);
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new EvaluatorError(
        `Evidence directory '${evidenceDir}' does not exist`,
        VERIFY_ERROR_CODES.E_MISSING_MANIFEST,
      );
    }
    throw err;
  }
  if (rootStat.isSymbolicLink()) {
    throw new EvaluatorError(
      `Refusing symlink evidence directory '${evidenceDir}'`,
      VERIFY_ERROR_CODES.E_SYMLINK_ESCAPE,
    );
  }
  if (!rootStat.isDirectory()) {
    throw new EvaluatorError(
      `Evidence path '${evidenceDir}' is not a directory`,
      VERIFY_ERROR_CODES.E_MISSING_MANIFEST,
    );
  }

  let safeRoot;
  try {
    safeRoot = assertSafeEvidenceRoot(evidenceDir, {
      workspaceDir: options.workspaceDir ?? null,
      gateDir: options.gateDir ?? null,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new EvaluatorError(
      msg,
      /symlink/i.test(msg) ? VERIFY_ERROR_CODES.E_SYMLINK_ESCAPE : VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
    );
  }

  const segments = relPath.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new EvaluatorError(
      `Unsafe traversal in relative evidence path '${relPath}'`,
      VERIFY_ERROR_CODES.E_SYMLINK_ESCAPE,
    );
  }

  let cursor = safeRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = path.join(cursor, segments[i]);
    let segStat;
    try {
      segStat = fs.lstatSync(cursor);
    } catch (err) {
      if (err?.code === "ENOENT") {
        throw new EvaluatorError(
          `Missing evidence file '${relPath}'`,
          VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE,
        );
      }
      throw err;
    }
    if (segStat.isSymbolicLink()) {
      throw new EvaluatorError(
        `Refusing symlink directory segment in evidence path '${relPath}'`,
        VERIFY_ERROR_CODES.E_SYMLINK_ESCAPE,
      );
    }
    if (!segStat.isDirectory()) {
      throw new EvaluatorError(
        `Non-directory segment in evidence path '${relPath}'`,
        VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
      );
    }
  }

  const absTarget = path.join(cursor, segments[segments.length - 1]);
  let leafStat;
  try {
    leafStat = fs.lstatSync(absTarget);
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new EvaluatorError(
        `Missing evidence file '${relPath}'`,
        relPath === "manifest.json"
          ? VERIFY_ERROR_CODES.E_MISSING_MANIFEST
          : VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE,
      );
    }
    throw err;
  }
  if (leafStat.isSymbolicLink()) {
    throw new EvaluatorError(
      `Refusing symlink evidence file '${relPath}'`,
      VERIFY_ERROR_CODES.E_SYMLINK_ESCAPE,
    );
  }

  const realRoot = fs.realpathSync(safeRoot);
  const realTarget = fs.realpathSync(absTarget);
  if (!isSameOrInside(realRoot, realTarget) || realRoot === realTarget) {
    throw new EvaluatorError(
      `Evidence file '${relPath}' escaped evidence directory`,
      VERIFY_ERROR_CODES.E_SYMLINK_ESCAPE,
    );
  }

  return readRegularFileSafe(absTarget);
}

/**
 * Safely collect diagnostic lines from `<evidenceDir>/stage-errors.log` if present,
 * refusing symlinks and never treating a log alone as a passing scan.
 *
 * @param {string | null | undefined} evidenceDir
 * @param {{ workspaceDir?: string | null, gateDir?: string | null }} [options]
 * @returns {Array<{ stage: string, message: string }>}
 */
function readStageErrorDiagnostics(evidenceDir, options = {}) {
  if (typeof evidenceDir !== "string" || evidenceDir.trim() === "") {
    return [];
  }
  try {
    const bytes = readEvidenceRelativeBytes(evidenceDir, "stage-errors.log", options);
    const text = bytes.toString("utf8").trim();
    if (!text) {
      return [];
    }
    return text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 50)
      .map((line) => ({ stage: "stage-errors.log", message: line }));
  } catch {
    return [];
  }
}

/**
 * Validate upstream handoff metadata before touching or trusting any artifact contents (A11Y-10.3).
 *
 * @param {Record<string, unknown>} [handoff]
 */
export function verifyHandoffMetadata(handoff = {}) {
  const safe = isPlainObject(handoff) ? handoff : {};
  const failureCodes = [];
  const errors = [];

  const checkoutOk =
    safe.governanceCheckoutSucceeded === undefined
      ? true
      : safe.governanceCheckoutSucceeded === true || safe.governanceCheckoutSucceeded === "true";
  if (!checkoutOk) {
    failureCodes.push(VERIFY_ERROR_CODES.E_CHECKOUT_FAILED);
    errors.push("Governance checkout failed before evaluation; failing closed");
  }

  if (safe.uploadSucceeded !== true) {
    failureCodes.push(VERIFY_ERROR_CODES.E_UPLOAD_FAILED);
    errors.push("Upstream artifact upload did not succeed (uploadSucceeded !== true)");
  }

  let normalizedArtifactId = null;
  if (typeof safe.artifactId === "number" && Number.isInteger(safe.artifactId) && safe.artifactId > 0) {
    normalizedArtifactId = String(safe.artifactId);
  } else if (
    typeof safe.artifactId === "string" &&
    safe.artifactId.trim() !== "" &&
    !CONTROL_CHAR_RE.test(safe.artifactId)
  ) {
    normalizedArtifactId = safe.artifactId.trim();
  }
  if (!normalizedArtifactId) {
    failureCodes.push(VERIFY_ERROR_CODES.E_MISSING_ARTIFACT_ID);
    errors.push("Missing or empty immutable artifactId output from capture upload");
  }

  const manifestSha =
    typeof safe.expectedManifestSha256 === "string" && HEX_64_RE.test(safe.expectedManifestSha256.trim())
      ? safe.expectedManifestSha256.trim().toLowerCase()
      : null;
  if (!manifestSha) {
    failureCodes.push(VERIFY_ERROR_CODES.E_INVALID_HANDOFF);
    errors.push("expectedManifestSha256 must be a 64-character hex SHA-256 digest");
  }

  const validRunId = normalizeRunId(safe.expectedRunId);
  if (!validRunId) {
    failureCodes.push(VERIFY_ERROR_CODES.E_INVALID_HANDOFF);
    errors.push("expectedRunId must be a valid non-empty run identifier");
  }

  const attemptNum = parsePositiveInteger(safe.expectedAttempt);
  const validAttempt = Number.isInteger(attemptNum) ? attemptNum : null;
  if (validAttempt === null) {
    failureCodes.push(VERIFY_ERROR_CODES.E_INVALID_HANDOFF);
    errors.push("expectedAttempt must be a positive integer");
  }

  const headSha =
    typeof safe.expectedHeadSha === "string" && HEX_40_RE.test(safe.expectedHeadSha.trim())
      ? safe.expectedHeadSha.trim().toLowerCase()
      : null;
  if (!headSha) {
    failureCodes.push(VERIFY_ERROR_CODES.E_INVALID_HANDOFF);
    errors.push("expectedHeadSha must be a 40-character hex Git commit SHA");
  }

  const uniqueCodes = [...new Set(failureCodes)];
  return {
    ok: uniqueCodes.length === 0,
    failureCode: uniqueCodes[0] ?? null,
    failureCodes: uniqueCodes,
    errors,
    normalized: {
      artifactId: normalizedArtifactId,
      artifactName:
        typeof safe.artifactName === "string" && safe.artifactName.trim()
          ? safe.artifactName.trim()
          : null,
      expectedManifestSha256: manifestSha,
      expectedRunId: validRunId,
      expectedAttempt: validAttempt,
      expectedHeadSha: headSha,
    },
  };
}

/**
 * Build a uniform fail-closed result for `readAndVerifyManifest`.
 *
 * @param {string} failureCode
 * @param {string[]} errors
 * @param {Record<string, unknown> | null} [manifest]
 * @param {string | null} [actualManifestSha256]
 * @param {Array<{ stage: string, message: string }>} [stageErrors]
 */
function manifestFail(
  failureCode,
  errors,
  manifest = null,
  actualManifestSha256 = null,
  stageErrors = [],
) {
  return {
    ok: false,
    corruptEvidence: true,
    failureCode,
    errors,
    manifest,
    actualManifestSha256,
    stageErrors,
  };
}

/**
 * Safely read `<evidenceDir>/manifest.json` without following symlinks, verify its SHA-256
 * against `expectedManifestSha256` via `timingSafeEqual` BEFORE calling `JSON.parse`, and
 * verify artifact identity (`runId`, `attempt`, `headSha`/`commitSha`, optional `artifactId`).
 *
 * @param {{
 *   evidenceDir: string,
 *   expectedManifestSha256: string,
 *   expectedRunId: string | number,
 *   expectedAttempt: string | number,
 *   expectedHeadSha: string,
 *   expectedArtifactId?: string | number | null,
 *   expectedArtifactName?: string | null,
 *   workspaceDir?: string | null,
 *   gateDir?: string | null
 * }} params
 */
export function readAndVerifyManifest({
  evidenceDir,
  expectedManifestSha256,
  expectedRunId,
  expectedAttempt,
  expectedHeadSha,
  expectedArtifactId = null,
  expectedArtifactName = null,
  workspaceDir = null,
  gateDir = null,
}) {
  if (typeof expectedManifestSha256 !== "string" || !HEX_64_RE.test(expectedManifestSha256.trim())) {
    return manifestFail(VERIFY_ERROR_CODES.E_INVALID_HANDOFF, [
      "expectedManifestSha256 must be a 64-character hex SHA-256 digest",
    ]);
  }
  const normalizedExpectedSha = expectedManifestSha256.trim().toLowerCase();
  const pathOpts = { workspaceDir, gateDir };

  let manifestBytes;
  try {
    manifestBytes = readEvidenceRelativeBytes(evidenceDir, "manifest.json", pathOpts);
  } catch (err) {
    const code = err instanceof EvaluatorError ? err.code : VERIFY_ERROR_CODES.E_MISSING_MANIFEST;
    return manifestFail(code, [err instanceof Error ? err.message : String(err)]);
  }

  // CRITICAL A11Y-10.3: Verify manifest SHA-256 via timingSafeEqual BEFORE JSON.parse!
  const actualManifestSha256 = sha256Bytes(manifestBytes);
  if (!timingSafeEqualHex(actualManifestSha256, normalizedExpectedSha)) {
    return manifestFail(
      VERIFY_ERROR_CODES.E_MANIFEST_DIGEST_MISMATCH,
      [`Manifest SHA-256 mismatch: expected ${normalizedExpectedSha}, got ${actualManifestSha256}`],
      null,
      actualManifestSha256,
    );
  }

  let parsed;
  try {
    parsed = parseSafeJson(manifestBytes.toString("utf8"), "manifest");
  } catch (err) {
    const isSyntax = err instanceof SyntaxError;
    return manifestFail(
      err instanceof EvaluatorError ? err.code : VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST,
      [
        isSyntax
          ? `Invalid manifest.json JSON: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err),
      ],
      null,
      actualManifestSha256,
    );
  }
  if (!isPlainObject(parsed)) {
    return manifestFail(
      VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST,
      ["manifest.json root must be a plain JSON object"],
      null,
      actualManifestSha256,
    );
  }

  const stageErrors = normalizeStageErrorList(parsed.stageErrors);
  const identityErrors = collectIdentityMismatches(
    parsed,
    {
      expectedRunId: String(expectedRunId).trim(),
      expectedAttempt: parsePositiveInteger(expectedAttempt),
      expectedHeadSha,
    },
    "Manifest",
    { requireFields: true },
  );

  if (
    expectedArtifactId !== null &&
    expectedArtifactId !== undefined &&
    Object.hasOwn(parsed, "artifactId") &&
    parsed.artifactId !== undefined &&
    parsed.artifactId !== null &&
    String(parsed.artifactId).trim() !== String(expectedArtifactId).trim()
  ) {
    identityErrors.push(
      `Manifest artifactId '${String(parsed.artifactId)}' does not match expected artifactId '${String(expectedArtifactId)}'`,
    );
  }
  if (
    expectedArtifactName !== null &&
    expectedArtifactName !== undefined &&
    Object.hasOwn(parsed, "artifactName") &&
    parsed.artifactName !== undefined &&
    parsed.artifactName !== null &&
    String(parsed.artifactName).trim() !== String(expectedArtifactName).trim()
  ) {
    identityErrors.push(
      `Manifest artifactName '${String(parsed.artifactName)}' does not match expected artifactName '${String(expectedArtifactName)}'`,
    );
  }

  if (identityErrors.length > 0) {
    return manifestFail(
      VERIFY_ERROR_CODES.E_WRONG_ARTIFACT_IDENTITY,
      identityErrors,
      parsed,
      actualManifestSha256,
      stageErrors,
    );
  }

  if (typeof parsed.stageErrorsLogPath === "string" && parsed.stageErrorsLogPath.trim() !== "") {
    if (typeof parsed.stageErrorsLogSha256 !== "string" || !HEX_64_RE.test(parsed.stageErrorsLogSha256.trim())) {
      return manifestFail(
        VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST,
        ["manifest declares stageErrorsLogPath without a valid 64-hex stageErrorsLogSha256 digest"],
        parsed,
        actualManifestSha256,
        stageErrors,
      );
    }
    let logBytes;
    try {
      logBytes = readEvidenceRelativeBytes(evidenceDir, parsed.stageErrorsLogPath, pathOpts);
    } catch (err) {
      return manifestFail(
        err instanceof EvaluatorError ? err.code : VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
        [err instanceof Error ? err.message : String(err)],
        parsed,
        actualManifestSha256,
        stageErrors,
      );
    }
    const actualLogSha = sha256Bytes(logBytes);
    if (!timingSafeEqualHex(actualLogSha, parsed.stageErrorsLogSha256)) {
      return manifestFail(
        VERIFY_ERROR_CODES.E_REPORT_DIGEST_MISMATCH,
        [`stageErrorsLogSha256 mismatch: expected ${parsed.stageErrorsLogSha256}, got ${actualLogSha}`],
        parsed,
        actualManifestSha256,
        stageErrors,
      );
    }
  }

  return {
    ok: true,
    corruptEvidence: false,
    failureCode: null,
    errors: [],
    manifest: parsed,
    actualManifestSha256,
    stageErrors,
  };
}

/**
 * Validate and extract a raw Lighthouse LHR report object without ever coercing missing/null
 * accessibility scores to `0` (A11Y-2.3, A11Y-10.3).
 *
 * @param {unknown} parsedLhr
 * @param {Record<string, unknown>} record
 * @returns {{ ok: boolean, code: string | null, error: string | null, runtimeError: string | null, score: number | null }}
 */
function validateParsedLighthouseReport(parsedLhr, record) {
  const recordRtErr = ownProp(record, "runtimeError", "lighthouseRuntimeError");
  const lhrRtErr =
    isPlainObject(parsedLhr) && Object.hasOwn(parsedLhr, "runtimeError")
      ? parsedLhr.runtimeError
      : undefined;
  const rtErr = recordRtErr ?? lhrRtErr;

  if (rtErr !== undefined && rtErr !== null) {
    let detail = "Lighthouse runtimeError";
    if (typeof rtErr === "string" && rtErr.trim()) {
      detail = rtErr.trim();
    } else if (isPlainObject(rtErr)) {
      detail =
        typeof rtErr.message === "string" && rtErr.message.trim()
          ? `${rtErr.code ? `${rtErr.code}: ` : ""}${rtErr.message.trim()}`
          : typeof rtErr.code === "string"
            ? rtErr.code
            : "Lighthouse runtimeError";
    }
    return {
      ok: false,
      code: VERIFY_ERROR_CODES.E_LIGHTHOUSE_RUNTIME_ERROR,
      error: `Lighthouse runtimeError: ${detail}`,
      runtimeError: detail,
      score: null,
    };
  }

  if (!isPlainObject(parsedLhr)) {
    return {
      ok: false,
      code: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
      error: "Lighthouse raw report root must be a plain JSON object",
      runtimeError: null,
      score: null,
    };
  }

  const emptyReason = detectEmptyRenderedApp(parsedLhr);
  if (emptyReason) {
    return {
      ok: false,
      code: VERIFY_ERROR_CODES.E_EMPTY_RENDERED_APP,
      error: emptyReason,
      runtimeError: null,
      score: null,
    };
  }

  const categories = Object.hasOwn(parsedLhr, "categories") ? parsedLhr.categories : null;
  const accessibility =
    isPlainObject(categories) && Object.hasOwn(categories, "accessibility")
      ? categories.accessibility
      : null;
  const score =
    isPlainObject(accessibility) && Object.hasOwn(accessibility, "score")
      ? accessibility.score
      : undefined;

  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
    return {
      ok: false,
      code: VERIFY_ERROR_CODES.E_LIGHTHOUSE_INVALID_SCORE,
      error: `Lighthouse categories.accessibility.score missing, null, or invalid (${String(score)})`,
      runtimeError: null,
      score: null,
    };
  }

  const finalUrl = parsedLhr.finalDisplayedUrl ?? parsedLhr.finalUrl;
  if (typeof finalUrl !== "string" || finalUrl !== record.actualUrl) {
    return {
      ok: false,
      code: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
      error: "Lighthouse final URL is missing or differs from the recorded page",
      runtimeError: null,
      score: null,
    };
  }
  return { ok: true, code: null, error: null, runtimeError: null, score };
}

/**
 * Validate and flatten raw `@axe-core/cli` JSON (object or non-empty array of runs).
 *
 * @param {unknown} parsedAxe
 * @param {unknown} actualUrl Post-redirect URL from the verified manifest.
 * @returns {{ ok: boolean, code: string | null, error: string | null, violations: unknown[] }}
 */
function validateParsedAxeReport(parsedAxe, actualUrl) {
  let runs;
  if (Array.isArray(parsedAxe)) {
    if (parsedAxe.length === 0) {
      return {
        ok: false,
        code: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
        error: "Raw axe report array must not be empty",
        violations: [],
      };
    }
    runs = parsedAxe;
  } else if (isPlainObject(parsedAxe)) {
    runs = [parsedAxe];
  } else {
    return {
      ok: false,
      code: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
      error: "Raw axe report must be a plain JSON object or non-empty array of scan objects",
      violations: [],
    };
  }

  const violations = [];
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    if (!isPlainObject(run)) {
      return {
        ok: false,
        code: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
        error: `Raw axe report run[${i}] must be a plain JSON object`,
        violations: [],
      };
    }
    if (run.toolError === true || run.error || run.runtimeError) {
      const msg = run.error || run.runtimeError || "axe reported toolError";
      return {
        ok: false,
        code: VERIFY_ERROR_CODES.E_SCANNER_FAILURE,
        error: `Raw axe report failed: ${typeof msg === "string" ? msg : JSON.stringify(msg)}`,
        violations: [],
      };
    }
    const emptyReason = detectEmptyRenderedApp(run);
    if (emptyReason) {
      return {
        ok: false,
        code: VERIFY_ERROR_CODES.E_EMPTY_RENDERED_APP,
        error: emptyReason,
        violations: [],
      };
    }
    if (!Object.hasOwn(run, "violations") || !Array.isArray(run.violations)) {
      return {
        ok: false,
        code: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
        error: `Raw axe report run[${i}] missing violations[] array`,
        violations: [],
      };
    }

    // The record's URL is already checked for locality. Match it exactly,
    // including query and fragment, before considering any waiver.
    if (typeof run.url !== "string" || run.url !== actualUrl) {
      return {
        ok: false,
        code: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
        error: `Raw axe report run[${i}] URL is missing or differs from the recorded page`,
        violations: [],
      };
    }

    for (const v of run.violations) {
      if (isPlainObject(v) && ["url", "actualUrl"].some((key) => Object.hasOwn(v, key) && v[key] !== actualUrl)) {
        return {
          ok: false,
          code: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
          error: `Raw axe report run[${i}] contains a finding for another page`,
          violations: [],
        };
      }
      violations.push(isPlainObject(v) ? { ...v, url: actualUrl } : v);
    }
  }

  return { ok: true, code: null, error: null, violations };
}

/**
 * Read a per-URL raw report file safely, verify its SHA-256 digest via `timingSafeEqual`
 * BEFORE calling `JSON.parse`, and check parsed JSON for prototype pollution.
 *
 * @param {string} evidenceDir
 * @param {string} relPath
 * @param {unknown} expectedSha
 * @param {string} label
 * @param {{ workspaceDir?: string | null, gateDir?: string | null }} pathOpts
 */
function readAndVerifyReportFile(evidenceDir, relPath, expectedSha, label, pathOpts) {
  if (typeof expectedSha !== "string" || !HEX_64_RE.test(expectedSha.trim())) {
    return {
      ok: false,
      code: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
      error: `${label} is missing a valid 64-hex SHA-256 digest in manifest`,
      parsed: null,
    };
  }
  let bytes;
  try {
    bytes = readEvidenceRelativeBytes(evidenceDir, relPath, pathOpts);
  } catch (err) {
    return {
      ok: false,
      code: err instanceof EvaluatorError ? err.code : VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE,
      error: err instanceof Error ? err.message : String(err),
      parsed: null,
    };
  }

  // CRITICAL A11Y-10.3: Verify digest BEFORE JSON.parse!
  const actualSha = sha256Bytes(bytes);
  if (!timingSafeEqualHex(actualSha, expectedSha)) {
    return {
      ok: false,
      code: VERIFY_ERROR_CODES.E_REPORT_DIGEST_MISMATCH,
      error: `${label} SHA-256 mismatch: expected ${expectedSha.toLowerCase()}, got ${actualSha}`,
      parsed: null,
    };
  }

  let parsed;
  try {
    parsed = parseSafeJson(bytes.toString("utf8"), label);
  } catch (err) {
    const isSyntax = err instanceof SyntaxError;
    return {
      ok: false,
      code: VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
      error: isSyntax
        ? `Invalid ${label} JSON: ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err),
      parsed: null,
    };
  }

  return { ok: true, code: null, error: null, parsed };
}

/**
 * Validate and index `manifest.records` by normalized `declaredUrl`, enforcing uniqueness,
 * slug integrity, and record-level identity.
 *
 * @param {unknown[]} records
 * @param {{ expectedRunId?: string, expectedAttempt?: number, expectedHeadSha?: string }} expectedIdentity
 * @param {(code: string, msg: string, isCorrupt?: boolean) => void} pushFailure
 */
function indexManifestRecords(records, expectedIdentity, pushFailure) {
  const recordMap = new Map();
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!isPlainObject(rec)) {
      pushFailure(VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST, `manifest.records[${i}] must be a plain object`, true);
      continue;
    }
    try {
      assertNoForbiddenKeysDeep(rec, `manifest.records[${i}]`);
    } catch (err) {
      pushFailure(
        VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST,
        err instanceof Error ? err.message : String(err),
        true,
      );
      continue;
    }

    let normDeclared;
    try {
      normDeclared = normalizeTargetUrl(rec.declaredUrl);
    } catch (err) {
      pushFailure(
        VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST,
        `manifest.records[${i}].declaredUrl invalid: ${err instanceof Error ? err.message : String(err)}`,
        true,
      );
      continue;
    }

    if (recordMap.has(normDeclared)) {
      pushFailure(
        VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST,
        `Duplicate manifest record for declaredUrl '${normDeclared}'`,
        true,
      );
      continue;
    }

    if (
      Object.hasOwn(rec, "urlSlug") &&
      rec.urlSlug !== undefined &&
      rec.urlSlug !== null &&
      rec.urlSlug !== createUrlSlug(normDeclared)
    ) {
      pushFailure(
        VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST,
        `manifest.records[${i}].urlSlug '${String(rec.urlSlug)}' does not match '${normDeclared}'`,
        true,
      );
      continue;
    }

    for (const idErr of collectIdentityMismatches(rec, expectedIdentity, `Record '${normDeclared}'`)) {
      pushFailure(VERIFY_ERROR_CODES.E_WRONG_ARTIFACT_IDENTITY, idErr, true);
    }

    recordMap.set(normDeclared, { rec, normDeclared });
  }
  return recordMap;
}

/**
 * Validate a single per-URL manifest record and verify/load its raw axe and Lighthouse reports.
 *
 * @param {{
 *   evidenceDir: string,
 *   rec: Record<string, unknown>,
 *   normDeclared: string,
 *   pathOpts: { workspaceDir?: string | null, gateDir?: string | null },
 *   pushFailure: (code: string, msg: string, isCorrupt?: boolean) => void
 * }} params
 */
function evaluateSingleRecord({ evidenceDir, rec, normDeclared, pathOpts, pushFailure }) {
  const entryErrors = [];
  const entryCodes = [];
  const addEntryFailure = (code, msg) => {
    entryCodes.push(code);
    entryErrors.push(msg);
    pushFailure(code, msg, CUSTODY_CORRUPT_CODES.has(code));
  };

  let normActual = null;
  if (rec.actualUrl !== null && rec.actualUrl !== undefined) {
    try {
      normActual = normalizeTargetUrl(rec.actualUrl);
    } catch (err) {
      addEntryFailure(
        VERIFY_ERROR_CODES.E_CORRUPT_REPORT,
        `Invalid actualUrl for '${normDeclared}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const rawStatus = ownProp(rec, "actualStatus", "readinessStatus", "httpStatus");
  const httpStatus = rawStatus === undefined ? null : rawStatus;
  if (httpStatus === null) {
    if (rec.toolError !== true) {
      addEntryFailure(
        VERIFY_ERROR_CODES.E_HTTP_ERROR,
        `Declared URL '${normDeclared}' is missing required HTTP readiness status (200..399)`,
      );
    }
  } else if (
    typeof httpStatus !== "number" ||
    !Number.isInteger(httpStatus) ||
    httpStatus < 200 ||
    httpStatus >= 400
  ) {
    addEntryFailure(
      VERIFY_ERROR_CODES.E_HTTP_ERROR,
      `Declared URL '${normDeclared}' failed HTTP status check (status=${String(httpStatus)})`,
    );
  }

  const pollOutcome =
    typeof rec.readinessPollOutcome === "string" ? rec.readinessPollOutcome.trim().toLowerCase() : null;
  if (pollOutcome && FAILED_POLL_OUTCOMES.has(pollOutcome) && (pollOutcome !== "http-error" || entryCodes.length === 0)) {
    addEntryFailure(
      VERIFY_ERROR_CODES.E_SCANNER_FAILURE,
      `Readiness poll failed for '${normDeclared}' (outcome=${pollOutcome})`,
    );
  }

  const emptyRecReason = detectEmptyRenderedApp(rec);
  if (rec.toolError !== true && (!Number.isSafeInteger(rec.renderedTextLength) || rec.renderedTextLength < 0)) {
    addEntryFailure(
      VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE,
      `Missing or invalid rendered text measurement for '${normDeclared}'`,
    );
  } else if (emptyRecReason) {
    addEntryFailure(VERIFY_ERROR_CODES.E_EMPTY_RENDERED_APP, `${normDeclared}: ${emptyRecReason}`);
  }

  for (const [field, label] of [
    ["axeExitCode", "Axe"],
    ["lighthouseExitCode", "Lighthouse"],
  ]) {
    if (rec[field] !== undefined && rec[field] !== null && rec[field] !== 0) {
      addEntryFailure(
        VERIFY_ERROR_CODES.E_SCANNER_FAILURE,
        `${label} scanner exited with code ${String(rec[field])} on '${normDeclared}'`,
      );
    }
  }

  if (rec.toolError === true && entryCodes.length === 0) {
    addEntryFailure(
      VERIFY_ERROR_CODES.E_SCANNER_FAILURE,
      rec.toolErrorReason
        ? `Scanner toolError on '${normDeclared}': ${String(rec.toolErrorReason)}`
        : `Scanner toolError=true on '${normDeclared}'`,
    );
  }

  let axeViolations = null;
  let axeErrorMsg = null;
  if (typeof rec.rawAxeReportPath === "string" && rec.rawAxeReportPath.trim() !== "") {
    const axeFile = readAndVerifyReportFile(
      evidenceDir,
      rec.rawAxeReportPath,
      rec.rawAxeReportSha256,
      `axe-report(${normDeclared})`,
      pathOpts,
    );
    if (!axeFile.ok) {
      addEntryFailure(axeFile.code, axeFile.error);
      axeErrorMsg = axeFile.error;
    } else {
      const axeValidated = validateParsedAxeReport(axeFile.parsed, rec.actualUrl);
      if (!axeValidated.ok) {
        addEntryFailure(axeValidated.code, `${normDeclared}: ${axeValidated.error}`);
        axeErrorMsg = axeValidated.error;
      } else {
        axeViolations = axeValidated.violations;
      }
    }
  } else if (rec.toolError !== true && entryCodes.length === 0) {
    axeErrorMsg = `Missing rawAxeReportPath for '${normDeclared}'`;
    addEntryFailure(VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE, axeErrorMsg);
  } else {
    axeErrorMsg = rec.toolErrorReason ? String(rec.toolErrorReason) : "Axe report unavailable";
  }

  let parsedLhr = null;
  let lighthouseOutcome = { ok: false, code: null, error: null, runtimeError: null, score: null };
  if (typeof rec.rawLighthouseReportPath === "string" && rec.rawLighthouseReportPath.trim() !== "") {
    const lhFile = readAndVerifyReportFile(
      evidenceDir,
      rec.rawLighthouseReportPath,
      rec.rawLighthouseReportSha256,
      `lighthouse-report(${normDeclared})`,
      pathOpts,
    );
    if (!lhFile.ok) {
      addEntryFailure(lhFile.code, lhFile.error);
      lighthouseOutcome.error = lhFile.error;
    } else {
      parsedLhr = lhFile.parsed;
      lighthouseOutcome = validateParsedLighthouseReport(parsedLhr, rec);
      if (!lighthouseOutcome.ok) {
        addEntryFailure(lighthouseOutcome.code, `${normDeclared}: ${lighthouseOutcome.error}`);
      }
    }
  } else {
    const recRt = ownProp(rec, "runtimeError", "lighthouseRuntimeError");
    if (recRt !== undefined && recRt !== null) {
      lighthouseOutcome = validateParsedLighthouseReport(null, rec);
      addEntryFailure(lighthouseOutcome.code, `${normDeclared}: ${lighthouseOutcome.error}`);
    } else if (rec.toolError !== true && entryCodes.length === 0) {
      const msg = `Missing rawLighthouseReportPath for '${normDeclared}'`;
      addEntryFailure(VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE, msg);
      lighthouseOutcome.error = msg;
    }
  }

  return {
    record: rec,
    declaredUrl: normDeclared,
    actualUrl: normActual ?? normDeclared,
    httpStatus,
    readinessPollOutcome: pollOutcome || "unknown",
    axeViolations,
    axeError: axeErrorMsg,
    parsedLhr,
    lighthouseScore: lighthouseOutcome.score,
    lighthouseRuntimeError: lighthouseOutcome.runtimeError,
    lighthouseError: lighthouseOutcome.error,
    entryOk: entryCodes.length === 0,
    entryErrors,
    entryCodes,
  };
}

/**
 * Verify and load per-URL axe and Lighthouse reports from `<evidenceDir>` against `manifest.records`
 * and optional `expectedUrls`, verifying raw report SHA-256 digests BEFORE parsing JSON (A11Y-10.3).
 *
 * @param {{
 *   evidenceDir: string,
 *   manifest: Record<string, unknown>,
 *   expectedUrls?: string[] | null,
 *   expectedRunId?: string,
 *   expectedAttempt?: number,
 *   expectedHeadSha?: string,
 *   workspaceDir?: string | null,
 *   gateDir?: string | null
 * }} params
 */
export function verifyAndLoadPerUrlReports({
  evidenceDir,
  manifest,
  expectedUrls = null,
  expectedRunId = undefined,
  expectedAttempt = undefined,
  expectedHeadSha = undefined,
  workspaceDir = null,
  gateDir = null,
}) {
  const records = Array.isArray(manifest?.records) ? manifest.records : null;
  const failureCodes = [];
  const errors = [];
  let corruptEvidence = false;

  const pushFailure = (code, msg, isCorrupt = CUSTODY_CORRUPT_CODES.has(code)) => {
    failureCodes.push(code);
    errors.push(msg);
    if (isCorrupt) {
      corruptEvidence = true;
    }
  };

  if (!records || records.length === 0) {
    const msg = "Manifest contains zero per-URL evidence records (diagnostic log alone cannot pass)";
    return {
      ok: false,
      corruptEvidence: true,
      failureCode: VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE,
      failureCodes: [VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE],
      errors: [msg],
      entries: [],
    };
  }

  let normalizedExpectedUrls = null;
  if (expectedUrls !== undefined && expectedUrls !== null) {
    if (!Array.isArray(expectedUrls) || expectedUrls.length === 0) {
      const msg = "expectedUrls must be a non-empty array when specified";
      return {
        ok: false,
        corruptEvidence: true,
        failureCode: VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE,
        failureCodes: [VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE],
        errors: [msg],
        entries: [],
      };
    }
    normalizedExpectedUrls = [];
    const seenExpected = new Set();
    for (const rawExpected of expectedUrls) {
      try {
        const norm = normalizeTargetUrl(rawExpected);
        if (!seenExpected.has(norm)) {
          seenExpected.add(norm);
          normalizedExpectedUrls.push(norm);
        }
      } catch (err) {
        pushFailure(
          VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST,
          `Invalid expectedUrl '${String(rawExpected)}': ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    }
  }

  const recordMap = indexManifestRecords(
    records,
    { expectedRunId, expectedAttempt, expectedHeadSha },
    pushFailure,
  );

  const orderedPairs = [];
  if (normalizedExpectedUrls) {
    for (const expUrl of normalizedExpectedUrls) {
      const match = recordMap.get(expUrl);
      if (!match) {
        pushFailure(
          VERIFY_ERROR_CODES.E_MISSING_URL_EVIDENCE,
          `Missing per-URL evidence record for expected target '${expUrl}'`,
          true,
        );
      } else {
        orderedPairs.push(match);
      }
    }
    for (const [normUrl, pair] of recordMap.entries()) {
      if (!normalizedExpectedUrls.includes(normUrl)) {
        orderedPairs.push(pair);
      }
    }
  } else {
    orderedPairs.push(...recordMap.values());
  }

  const pathOpts = { workspaceDir, gateDir };
  const entries = orderedPairs.map(({ rec, normDeclared }) =>
    evaluateSingleRecord({ evidenceDir, rec, normDeclared, pathOpts, pushFailure }),
  );

  const uniqueCodes = [...new Set(failureCodes)];
  return {
    ok: uniqueCodes.length === 0,
    corruptEvidence,
    failureCode: uniqueCodes[0] ?? null,
    failureCodes: uniqueCodes,
    errors,
    entries,
  };
}

/**
 * Helper to build a fail-closed evaluator response with preserved diagnostics & summary.
 *
 * @param {Record<string, unknown>} params
 */
function buildEvaluationFailure({
  failureCode,
  failureCodes,
  errors,
  corruptEvidence,
  stageErrors,
  artifact,
  opts,
  urlResults = [],
}) {
  const codes = [...new Set(failureCodes && failureCodes.length > 0 ? failureCodes : [failureCode])];
  const summaryInput = {
    mode: "ui:true",
    passed: false,
    pr: opts.pr ?? undefined,
    completeness: {
      automatedComplete: false,
      ...(isPlainObject(opts.completeness) ? opts.completeness : {}),
    },
    urlResults,
    stageErrors,
    exemptions: { active: [], errors: [] },
    artifact,
  };
  return {
    ok: false,
    passed: false,
    verdict: "fail",
    corruptEvidence,
    failureCode: codes[0],
    failureCodes: codes,
    errors,
    axePassed: false,
    lighthousePassed: false,
    waiverValidationOk: false,
    rawFindings: [],
    appliedWaivers: [],
    unusedWaivers: [],
    remainingBlocking: [],
    moderateMinor: [],
    urlResults,
    exemptFileChanged: false,
    requiresOwnerApproval: false,
    approvalRequirement: null,
    stageErrors,
    artifact,
    summaryInput,
    summaryMarkdown: renderSummary(summaryInput),
    annotations: formatAnnotations(summaryInput),
  };
}

/**
 * Normalize raw YAML, exemption arrays, `{ exemptions }`, or pre-validated
 * `loadBaseWaivers()` / `validateWaivers()` objects into a single validated waiver set.
 *
 * @param {unknown} waivers
 * @param {Date | string} nowValue
 */
function normalizeWaiverInput(waivers, nowValue) {
  if (waivers === null || waivers === undefined || typeof waivers === "string") {
    return validateWaivers(waivers ?? null, { now: nowValue });
  }
  if (Array.isArray(waivers)) {
    return validateWaivers({ exemptions: waivers }, { now: nowValue });
  }
  if (isPlainObject(waivers)) {
    assertNoForbiddenKeysDeep(waivers, "waivers");
    if (Object.hasOwn(waivers, "exemptions")) {
      return validateWaivers(waivers, { now: nowValue });
    }
    if (Object.hasOwn(waivers, "active") && Array.isArray(waivers.active)) {
      const revalidated = validateWaivers(
        {
          exemptions: waivers.active.map((entry) => {
            if (!isPlainObject(entry)) return entry;
            assertNoForbiddenKeysDeep(entry, "waivers.active[]");
            return {
              repository: entry.repository,
              url: entry.normalizedUrl ?? entry.url,
              rule: entry.rule,
              reason: entry.reason,
              approver: entry.approver,
              created: entry.created,
              expires: entry.expires,
            };
          }),
        },
        { now: nowValue },
      );

      const priorErrors = Array.isArray(waivers.errors) ? waivers.errors.map(String) : [];
      const priorOk = waivers.ok !== false && waivers.valid !== false && priorErrors.length === 0;
      const mergedErrors = [...new Set([...priorErrors, ...revalidated.errors])];
      const ok = priorOk && revalidated.ok && mergedErrors.length === 0;

      return {
        ...revalidated,
        ok,
        valid: ok,
        errors: mergedErrors,
        rejected: [
          ...(Array.isArray(waivers.rejected) ? waivers.rejected : []),
          ...revalidated.rejected,
        ],
        expired: [
          ...(Array.isArray(waivers.expired) ? waivers.expired : []),
          ...revalidated.expired,
        ],
        exemptFileChanged: Boolean(waivers.exemptFileChanged),
        requiresOwnerApproval: Boolean(waivers.requiresOwnerApproval),
        approvalRequirement: waivers.approvalRequirement ?? null,
      };
    }
  }
  throw new EvaluatorError(
    "waivers must be a validateWaivers/loadBaseWaivers result, array of entries, or YAML string",
    VERIFY_ERROR_CODES.E_WAIVER_INVALID,
  );
}

/**
 * Load and validate active waivers exclusively from `origin/<base_ref>` (or test overrides).
 *
 * @param {Record<string, unknown>} opts
 * @param {Date | string} nowValue
 */
function resolveWaiverSource(opts, nowValue) {
  try {
    let loadedWaivers;
    if (opts.waivers !== undefined) {
      loadedWaivers = normalizeWaiverInput(opts.waivers, nowValue);
    } else if (opts.baseExemptionsYaml !== undefined) {
      loadedWaivers = validateWaivers(opts.baseExemptionsYaml, { now: nowValue });
    } else if (opts.repoDir !== undefined && opts.repoDir !== null) {
      loadedWaivers = loadBaseWaivers({
        repoDir: opts.repoDir,
        baseRef: opts.baseRef ?? "main",
        headRef: opts.headRef,
        changedFiles: opts.changedFiles,
        exemptChanged: opts.exemptChanged,
        now: nowValue,
      });
    } else {
      loadedWaivers = validateWaivers(null, { now: nowValue });
    }
    return { loadedWaivers, waiverLoadError: null };
  } catch (err) {
    const waiverLoadError = err instanceof Error ? err.message : String(err);
    return {
      waiverLoadError,
      loadedWaivers: {
        ok: false,
        valid: false,
        exists: true,
        active: [],
        waivers: [],
        rejected: [],
        expired: [],
        errors: [waiverLoadError],
        exemptFileChanged: false,
        requiresOwnerApproval: false,
        approvalRequirement: null,
      },
    };
  }
}

/**
 * Slice `globalAxe.rawFindings` back onto each scannable URL entry in exact traversal order
 * so per-URL summaries avoid re-running `applyWaivers` inside the URL loop.
 *
 * @param {Array<{ axeViolations: unknown[] | null }>} entries
 * @param {unknown[] | undefined} rawFindings
 */
function buildRowFindingsMap(entries, rawFindings) {
  const byEntry = new Map();
  if (!Array.isArray(rawFindings)) {
    return byEntry;
  }
  let offset = 0;
  for (const entry of entries) {
    if (entry.axeViolations === null) continue;
    const len = entry.axeViolations.length;
    byEntry.set(entry, rawFindings.slice(offset, offset + len));
    offset += len;
  }
  return byEntry;
}

/**
 * Summarize a single URL row's axe findings and Lighthouse measurement for `summary.js`.
 */
function buildUrlSummaryRow({
  entry,
  rowFindings,
  waivedFindings,
  waiverValidationOk,
  lhMeasured,
  opts,
  ephemeralPort,
  waiverLoadError,
  waiverEvalError,
}) {
  let canonicalUrl = entry.declaredUrl;
  try {
    canonicalUrl = canonicalizeRuntimeUrl(entry.actualUrl, {
      canonicalOrigin: opts.canonicalOrigin ?? new URL(entry.declaredUrl).origin,
      ephemeralPort,
    });
  } catch {
    canonicalUrl = entry.declaredUrl;
  }

  let axeSummary;
  let rowAxePassed = false;
  if (entry.axeViolations !== null && !waiverLoadError && !waiverEvalError && rowFindings) {
    let critCount = 0;
    let serCount = 0;
    let waivedCount = 0;
    let modTotal = 0;
    let minTotal = 0;
    const modMap = new Map();
    const minMap = new Map();

    for (const pf of rowFindings) {
      if (waivedFindings.has(pf)) {
        waivedCount += 1;
        continue;
      }

      const isModerateOrMinor =
        !pf.ruleError &&
        pf.normalizedUrl !== null &&
        (pf.impact === "moderate" || pf.impact === "minor");
      if (isModerateOrMinor) {
        const count = pf.nodeCount > 0 ? pf.nodeCount : 1;
        if (pf.impact === "minor") {
          minTotal += 1;
          minMap.set(pf.rule, (minMap.get(pf.rule) ?? 0) + count);
        } else {
          modTotal += 1;
          modMap.set(pf.rule, (modMap.get(pf.rule) ?? 0) + count);
        }
        continue;
      }

      if (pf.impact === "serious") serCount += 1;
      else critCount += 1;
    }

    rowAxePassed = waiverValidationOk && critCount === 0 && serCount === 0;
    axeSummary = {
      critical: critCount,
      serious: serCount,
      moderate: modTotal,
      minor: minTotal,
      waivedCount,
      rawBlockingCount: critCount + serCount + waivedCount,
      moderateFindings: Array.from(modMap.entries(), ([id, count]) => ({ id, count })),
      minorFindings: Array.from(minMap.entries(), ([id, count]) => ({ id, count })),
      toolError: entry.axeError ?? undefined,
    };
  } else {
    axeSummary = {
      toolError: entry.axeError || waiverLoadError || waiverEvalError || "Axe scan unavailable",
    };
  }

  const lhSummary = lhMeasured
    ? {
        score: lhMeasured.score,
        minScore: LIGHTHOUSE_MIN_SCORE,
        passed: lhMeasured.passed,
        ...(lhMeasured.runtimeError ? { runtimeError: lhMeasured.runtimeError } : {}),
      }
    : {
        score: null,
        minScore: LIGHTHOUSE_MIN_SCORE,
        passed: false,
        ...(entry.lighthouseRuntimeError ? { runtimeError: entry.lighthouseRuntimeError } : {}),
      };

  return {
    url: entry.actualUrl,
    canonicalUrl,
    httpStatus: entry.httpStatus,
    readiness: entry.readinessPollOutcome,
    passed: entry.entryOk && rowAxePassed && lhSummary.passed,
    axe: axeSummary,
    lighthouse: lhSummary,
  };
}

/**
 * Compute final pass/fail verdict, error rollups, exemption summaries, and rendered report
 * from verified per-URL records and single-pass waiver/Lighthouse threshold checks.
 */
function buildEvaluationOutcome({
  perUrlRes,
  manifest,
  manifestRes,
  loadedWaivers,
  waiverLoadError,
  waiverEvalError,
  globalAxe,
  globalLh,
  lhByDeclaredUrl,
  ephemeralPort,
  opts,
  retainedDiagnostics,
  fullArtifactRef,
}) {
  const waiverOk = Boolean(!waiverLoadError && !waiverEvalError && globalAxe?.waiverValidationOk);
  // applyWaivers shares each raw finding with its disposition. Reuse that
  // decision even if two findings have the same URL and rule but different impacts.
  const waivedFindings = new Set(globalAxe?.waivedFindings);
  const rowFindingsMap = buildRowFindingsMap(perUrlRes.entries, globalAxe?.rawFindings);

  const urlResults = perUrlRes.entries.map((entry) =>
    buildUrlSummaryRow({
      entry,
      rowFindings: rowFindingsMap.get(entry) ?? null,
      waivedFindings,
      waiverValidationOk: Boolean(globalAxe?.waiverValidationOk),
      lhMeasured: lhByDeclaredUrl.get(entry.declaredUrl),
      opts,
      ephemeralPort,
      waiverLoadError,
      waiverEvalError,
    }),
  );

  const allFailureCodes = [...perUrlRes.failureCodes];
  const allErrors = [...perUrlRes.errors];
  const manifestFailed =
    manifest.toolError === true || manifest.status === "failed" || manifestRes.stageErrors.length > 0;
  if (manifestFailed) {
    if (allFailureCodes.length === 0) allFailureCodes.push(VERIFY_ERROR_CODES.E_SCANNER_FAILURE);
    if (manifest.toolError === true && allErrors.length === 0) allErrors.push("Manifest recorded toolError=true");
  }

  if (!waiverOk) {
    allFailureCodes.push(VERIFY_ERROR_CODES.E_WAIVER_INVALID);
    if (waiverLoadError) allErrors.push(waiverLoadError);
    if (waiverEvalError) allErrors.push(waiverEvalError);
    if (globalAxe?.waiverErrors?.length) allErrors.push(...globalAxe.waiverErrors);
  }

  const axePassed = perUrlRes.ok && !manifestFailed && waiverOk && Boolean(globalAxe?.passed);
  if (globalAxe && globalAxe.remainingBlocking.length > 0) {
    allFailureCodes.push(VERIFY_ERROR_CODES.E_AXE_VIOLATIONS);
    for (const b of globalAxe.remainingBlocking) {
      allErrors.push(
        `Blocking axe finding '${String(b.rule)}' (${String(b.impact)}) on ${String(b.normalizedUrl || b.rawUrl)}: ${b.blockingReason}`,
      );
    }
  }

  if (urlResults.some((row) => row.lighthouse.score !== null && !row.lighthouse.passed)) {
    allFailureCodes.push(VERIFY_ERROR_CODES.E_LIGHTHOUSE_THRESHOLD);
    allErrors.push(...globalLh.errors);
  }
  const lighthousePassed =
    perUrlRes.ok &&
    !manifestFailed &&
    urlResults.length > 0 &&
    urlResults.every((row) => row.lighthouse.passed === true);

  const uniqueFailureCodes = [...new Set(allFailureCodes)];
  const uniqueErrors = [...new Set(allErrors.filter(Boolean))];
  const overallPassed =
    perUrlRes.ok &&
    !perUrlRes.corruptEvidence &&
    !manifestFailed &&
    axePassed &&
    lighthousePassed &&
    uniqueFailureCodes.length === 0;

  const appliedCountMap = new Map();
  for (const item of globalAxe?.appliedWaivers ?? []) {
    const w = item.waiver;
    const k = `${w.repository.toLowerCase()}\0${w.url}\0${w.rule}`;
    appliedCountMap.set(k, (appliedCountMap.get(k) ?? 0) + 1);
  }
  const summaryExemptionsActive = (loadedWaivers?.active ?? []).map((w) => ({
    repository: w.repository,
    url: w.normalizedUrl,
    ruleId: w.rule,
    approver: w.approver,
    expires: w.expires,
    reason: w.reason,
    appliedCount: appliedCountMap.get(`${w.repositoryNormalized}\0${w.normalizedUrl}\0${w.rule}`) ?? 0,
  }));

  const stageErrors = dedupeStageErrors([
    ...retainedDiagnostics,
    ...manifestRes.stageErrors,
    ...uniqueErrors.map((msg) => ({ stage: "evaluate", message: msg })),
  ]);

  const summaryInput = {
    mode: "ui:true",
    passed: overallPassed,
    pr: opts.pr ?? undefined,
    completeness: {
      automatedComplete: !perUrlRes.corruptEvidence && !manifestFailed && perUrlRes.ok,
      ...(isPlainObject(opts.completeness) ? opts.completeness : {}),
    },
    urlResults,
    stageErrors,
    exemptions: {
      active: summaryExemptionsActive,
      errors: loadedWaivers?.errors ?? [],
    },
    artifact: fullArtifactRef,
  };

  return {
    ok: overallPassed,
    passed: overallPassed,
    verdict: overallPassed ? "pass" : "fail",
    corruptEvidence: perUrlRes.corruptEvidence,
    failureCode: overallPassed ? null : (uniqueFailureCodes[0] ?? VERIFY_ERROR_CODES.E_SCANNER_FAILURE),
    failureCodes: overallPassed ? [] : uniqueFailureCodes,
    errors: uniqueErrors,
    axePassed,
    lighthousePassed,
    waiverValidationOk: waiverOk,
    rawFindings: globalAxe?.rawFindings ?? [],
    appliedWaivers: globalAxe?.appliedWaivers ?? [],
    unusedWaivers: globalAxe?.unusedWaivers ?? [],
    remainingBlocking: globalAxe?.remainingBlocking ?? [],
    moderateMinor: globalAxe?.moderateMinor ?? [],
    urlResults,
    exemptFileChanged: Boolean(globalAxe?.exemptFileChanged ?? loadedWaivers?.exemptFileChanged),
    requiresOwnerApproval: Boolean(
      globalAxe?.requiresOwnerApproval ?? loadedWaivers?.requiresOwnerApproval,
    ),
    approvalRequirement: globalAxe?.approvalRequirement ?? loadedWaivers?.approvalRequirement ?? null,
    stageErrors,
    artifact: fullArtifactRef,
    summaryInput,
    summaryMarkdown: renderSummary(summaryInput),
    annotations: formatAnnotations(summaryInput),
  };
}

/**
 * Evaluate captured accessibility evidence fail-closed (`A11Y-2.1`, `A11Y-2.2`, `A11Y-2.3`,
 * `A11Y-10.3`, `A11Y-10.4`).
 *
 * @param {Record<string, unknown>} [options]
 */
export async function evaluateEvidence(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const handoff = verifyHandoffMetadata(opts);

  const pathOpts = {
    workspaceDir: opts.workspaceDir ?? null,
    gateDir: opts.gateDir ?? null,
  };
  const retainedDiagnostics = [
    ...normalizeStageErrorList(opts.stageErrors),
    ...readStageErrorDiagnostics(opts.evidenceDir, pathOpts),
  ];

  const artifactRef = {
    artifactId: handoff.normalized.artifactId ?? (opts.artifactId ? String(opts.artifactId) : ""),
    artifactName: handoff.normalized.artifactName ?? "",
    manifestSha256: handoff.normalized.expectedManifestSha256 ?? "",
    runId: handoff.normalized.expectedRunId ?? "",
    runAttempt: handoff.normalized.expectedAttempt !== null ? String(handoff.normalized.expectedAttempt) : "",
  };

  if (!handoff.ok) {
    return buildEvaluationFailure({
      failureCode: handoff.failureCode,
      failureCodes: handoff.failureCodes,
      errors: handoff.errors,
      corruptEvidence: true,
      stageErrors: dedupeStageErrors([
        ...retainedDiagnostics,
        ...handoff.errors.map((msg) => ({ stage: "evaluate", message: msg })),
      ]),
      artifact: artifactRef,
      opts,
    });
  }

  const norm = handoff.normalized;
  const manifestRes = readAndVerifyManifest({
    evidenceDir: opts.evidenceDir,
    expectedManifestSha256: norm.expectedManifestSha256,
    expectedRunId: norm.expectedRunId,
    expectedAttempt: norm.expectedAttempt,
    expectedHeadSha: norm.expectedHeadSha,
    expectedArtifactId: norm.artifactId,
    expectedArtifactName: norm.artifactName,
    ...pathOpts,
  });

  if (!manifestRes.ok) {
    return buildEvaluationFailure({
      failureCode: manifestRes.failureCode,
      errors: manifestRes.errors,
      corruptEvidence: true,
      stageErrors: dedupeStageErrors([
        ...retainedDiagnostics,
        ...manifestRes.stageErrors,
        ...manifestRes.errors.map((msg) => ({ stage: "evaluate", message: msg })),
      ]),
      artifact: artifactRef,
      opts,
    });
  }

  const manifest = manifestRes.manifest;
  const fullArtifactRef = {
    ...artifactRef,
    artifactName: artifactRef.artifactName || String(manifest.artifactName || ""),
  };
  const expectedUrls =
    opts.expectedUrls ?? (isPlainObject(opts.config) && Array.isArray(opts.config.urls) ? opts.config.urls : null);

  const perUrlRes = verifyAndLoadPerUrlReports({
    evidenceDir: opts.evidenceDir,
    manifest,
    expectedUrls,
    expectedRunId: norm.expectedRunId,
    expectedAttempt: norm.expectedAttempt,
    expectedHeadSha: norm.expectedHeadSha,
    ...pathOpts,
  });

  const nowValue = opts.now ?? new Date();
  const { loadedWaivers, waiverLoadError } = resolveWaiverSource(opts, nowValue);
  const repositoryForWaivers =
    opts.repository !== undefined && opts.repository !== null
      ? opts.repository
      : loadedWaivers.active.length > 0
        ? ""
        : "local/unscoped";
  const ephemeralPort = opts.ephemeralPort ?? manifest.hostPort ?? undefined;

  let globalAxe = null;
  let waiverEvalError = null;
  if (!waiverLoadError) {
    try {
      globalAxe = applyWaivers({
        waivers: loadedWaivers,
        perUrlResults: perUrlRes.entries
          .filter((entry) => entry.axeViolations !== null)
          .map((entry) => ({
            declaredUrl: entry.declaredUrl,
            actualUrl: entry.actualUrl,
            axe: { violations: entry.axeViolations },
          })),
        repository: repositoryForWaivers,
        canonicalOrigin: opts.canonicalOrigin ?? undefined,
        ephemeralPort,
        now: nowValue,
        changedFiles: opts.changedFiles,
        exemptChanged: opts.exemptChanged,
      });
    } catch (err) {
      waiverEvalError = err instanceof Error ? err.message : String(err);
    }
  }

  const scannableLhRows = perUrlRes.entries
    .filter((entry) => entry.parsedLhr !== null && entry.lighthouseScore !== null)
    .map((entry) => ({
      declaredUrl: entry.declaredUrl,
      actualUrl: entry.actualUrl,
      lighthouse: entry.parsedLhr,
    }));

  let globalLh = { passed: true, results: [], failingUrls: [], errors: [] };
  if (scannableLhRows.length > 0) {
    try {
      globalLh = evaluateLighthouseIndependent(scannableLhRows, {
        canonicalOrigin: opts.canonicalOrigin ?? undefined,
        ephemeralPort,
      });
    } catch (err) {
      waiverEvalError = waiverEvalError || (err instanceof Error ? err.message : String(err));
      globalLh = {
        passed: false,
        threshold: LIGHTHOUSE_MIN_SCORE,
        results: [],
        failingUrls: [],
        errors: [err instanceof Error ? err.message : String(err)],
      };
    }
  }

  const lhByDeclaredUrl = new Map();
  let lhIdx = 0;
  for (const entry of perUrlRes.entries) {
    if (entry.parsedLhr !== null && entry.lighthouseScore !== null) {
      lhByDeclaredUrl.set(entry.declaredUrl, globalLh.results[lhIdx] ?? null);
      lhIdx += 1;
    }
  }

  return buildEvaluationOutcome({
    perUrlRes,
    manifest,
    manifestRes,
    loadedWaivers,
    waiverLoadError,
    waiverEvalError,
    globalAxe,
    globalLh,
    lhByDeclaredUrl,
    ephemeralPort,
    opts,
    retainedDiagnostics,
    fullArtifactRef,
  });
}

/**
 * Normalize an upstream workflow job result string (`success`, `failure`, `cancelled`, `skipped`).
 *
 * @param {unknown} val
 * @returns {string}
 */
function normalizeJobOutcome(val) {
  return typeof val === "string" ? val.trim().toLowerCase() : "";
}

/**
 * Evaluate the final `level-a` (`if: always()`) aggregator gate across `classify`, `capture`,
 * `upload-artifact`, governance checkout, and `evaluate` (A11Y-10.3, A11Y-3.1, A11Y-1.10).
 * Always fails closed if any required stage failed or was unexpectedly skipped, while
 * preserving all available diagnostics and rendering the fixed `A11Y-1.10` summary.
 *
 * @param {Record<string, unknown>} [params]
 */
export function evaluateStageGate(params = {}) {
  const safe = isPlainObject(params) ? params : {};
  const rawMode = typeof safe.mode === "string" ? safe.mode.trim().toLowerCase() : "undeclared";
  const normalizedMode =
    rawMode === "ui" || rawMode === "ui:true"
      ? "ui:true"
      : rawMode === "no-ui" || rawMode === "ui:false"
        ? "ui:false"
        : "undeclared";

  const classifyResult = normalizeJobOutcome(safe.classifyResult);
  const captureResult = normalizeJobOutcome(safe.captureResult);
  const evaluateResult = normalizeJobOutcome(safe.evaluateResult);
  const uploadResult = normalizeJobOutcome(safe.uploadResult);

  const gateErrors = [];
  const evalErrors = [];
  const failureCodes = [];
  const evaluation = isPlainObject(safe.evaluation) ? safe.evaluation : null;

  const checkoutFlagOk =
    safe.governanceCheckoutSucceeded === undefined
      ? true
      : safe.governanceCheckoutSucceeded === true ||
        (typeof safe.governanceCheckoutSucceeded === "string" &&
          safe.governanceCheckoutSucceeded.trim().toLowerCase() === "true");
  const checkoutResultOk =
    safe.evaluateCheckoutResult === undefined ||
    normalizeJobOutcome(safe.evaluateCheckoutResult) === "success";
  if (!checkoutFlagOk || !checkoutResultOk) {
    failureCodes.push(VERIFY_ERROR_CODES.E_CHECKOUT_FAILED);
    gateErrors.push("Governance checkout failed in evaluate job");
  }

  if (classifyResult !== "success") {
    failureCodes.push(VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);
    gateErrors.push(`classify job did not succeed (result=${classifyResult || "missing"})`);
  }

  if (normalizedMode === "undeclared") {
    failureCodes.push(VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);
    gateErrors.push(
      safe.classificationError
        ? String(safe.classificationError)
        : "Classification resolved to undeclared (fail closed)",
    );
  } else if (normalizedMode === "ui:false") {
    if (captureResult && captureResult !== "skipped" && captureResult !== "success") {
      failureCodes.push(VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);
      gateErrors.push(`Unexpected capture outcome on ui:false run (${captureResult})`);
    }
    if (evaluateResult && evaluateResult !== "skipped" && evaluateResult !== "success") {
      failureCodes.push(VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);
      gateErrors.push(`Unexpected evaluate outcome on ui:false run (${evaluateResult})`);
    }
  } else {
    if (captureResult !== "success") {
      failureCodes.push(VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);
      gateErrors.push(`capture job did not succeed (result=${captureResult || "missing"})`);
    }
    if (safe.captureStatus === "failed" || safe.captureToolError === true) {
      failureCodes.push(VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);
      gateErrors.push("capture stage reported failed status or toolError");
    }
    const uploadResultOk = safe.uploadResult === undefined || uploadResult === "success";
    const uploadOk =
      uploadResultOk &&
      (safe.uploadSucceeded === true ||
        (safe.uploadSucceeded === undefined && uploadResult === "success"));
    if (!uploadOk) {
      failureCodes.push(VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);
      gateErrors.push("capture artifact upload did not succeed");
    }
    if (evaluateResult !== "success") {
      failureCodes.push(VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);
      gateErrors.push(`evaluate job did not succeed (result=${evaluateResult || "missing"})`);
    }
    if (evaluation) {
      if (evaluation.passed !== true || evaluation.corruptEvidence === true) {
        failureCodes.push(evaluation.failureCode || VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);
        if (Array.isArray(evaluation.errors)) evalErrors.push(...evaluation.errors.map(String));
      }
    } else if (safe.evaluatePassed !== undefined && safe.evaluatePassed !== true) {
      failureCodes.push(VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);
      gateErrors.push("evaluate verdict did not pass");
    } else if (evaluateResult === "success" && safe.evaluatePassed === undefined) {
      failureCodes.push(VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED);
      gateErrors.push("Missing evaluation verdict from evaluate job");
    }
  }

  const priorStageErrors = [
    ...normalizeStageErrorList(safe.stageErrors),
    ...(Array.isArray(evaluation?.stageErrors) ? evaluation.stageErrors : []),
  ];
  const seenStageMessages = new Set(priorStageErrors.map((item) => item.message));
  const missingEvalStageErrors = evalErrors
    .filter((msg) => !seenStageMessages.has(msg))
    .map((msg) => ({ stage: "evaluate", message: msg }));
  for (const item of missingEvalStageErrors) {
    seenStageMessages.add(item.message);
  }
  const uniqueGateStageErrors = gateErrors
    .filter((msg) => !seenStageMessages.has(msg))
    .map((msg) => ({ stage: "level-a", message: msg }));

  const dedupedStageErrors = dedupeStageErrors([
    ...priorStageErrors,
    ...missingEvalStageErrors,
    ...uniqueGateStageErrors,
  ]);
  const allErrors = [...gateErrors, ...evalErrors];

  const uniqueCodes = [...new Set(failureCodes)];
  const passed = uniqueCodes.length === 0 && normalizedMode !== "undeclared";

  const summaryInput = {
    mode: normalizedMode,
    passed,
    pr: safe.pr ?? evaluation?.summaryInput?.pr ?? undefined,
    rationale: safe.rationale ?? undefined,
    driftFiles: Array.isArray(safe.driftFiles) ? safe.driftFiles : undefined,
    classificationError: safe.classificationError ?? undefined,
    completeness: {
      automatedComplete:
        normalizedMode === "ui:false"
          ? passed
          : normalizedMode === "ui:true"
            ? Boolean(evaluation?.summaryInput?.completeness?.automatedComplete ?? passed)
            : false,
      ...(isPlainObject(safe.completeness) ? safe.completeness : {}),
    },
    urlResults: evaluation?.urlResults ?? [],
    stageErrors: normalizedMode === "ui:false" && passed ? [] : dedupedStageErrors,
    exemptions: evaluation?.summaryInput?.exemptions ?? { active: [], errors: [] },
    artifact: safe.artifact ?? evaluation?.artifact ?? undefined,
  };

  return {
    ok: passed,
    passed,
    verdict: passed ? "pass" : "fail",
    mode: normalizedMode,
    failureCode: passed ? null : (uniqueCodes[0] ?? VERIFY_ERROR_CODES.E_STAGE_GATE_FAILED),
    failureCodes: passed ? [] : uniqueCodes,
    errors: [...new Set(allErrors)],
    stageErrors: dedupedStageErrors,
    summaryInput,
    summaryMarkdown: renderSummary(summaryInput),
    annotations: formatAnnotations(summaryInput),
  };
}

/**
 * Format a single `$GITHUB_OUTPUT` entry using CSPRNG heredoc delimiters when multiline
 * or explicitly requested.
 *
 * @param {string} key
 * @param {unknown} value
 * @param {boolean} [forceHeredoc=false]
 * @returns {string}
 */
function formatGithubOutputEntry(key, value, forceHeredoc = false) {
  const normalized = String(value ?? "").replace(/\r\n?/g, "\n");
  if (!forceHeredoc && !normalized.includes("\n")) {
    return `${key}=${normalized}`;
  }
  let delimiter;
  do {
    delimiter = `ghadelimiter_${crypto.randomBytes(16).toString("hex")}`;
  } while (normalized.includes(delimiter));
  return `${key}<<${delimiter}\n${normalized}\n${delimiter}`;
}

/**
 * Format evaluator or stage-gate results safely for `$GITHUB_OUTPUT` (`A11Y-10.3`, `A11Y-1.10`).
 *
 * @param {Record<string, unknown>} result
 * @returns {string}
 */
export function formatEvaluatorGithubOutputs(result) {
  const safe = result && typeof result === "object" ? result : {};
  const summaryPayload = {
    verdict: safe.verdict ?? (safe.passed === true ? "pass" : "fail"),
    passed: Boolean(safe.passed),
    corruptEvidence: Boolean(safe.corruptEvidence),
    failureCode: safe.failureCode ?? null,
    axePassed: safe.axePassed ?? null,
    lighthousePassed: safe.lighthousePassed ?? null,
    urlResults: Array.isArray(safe.urlResults) ? safe.urlResults : [],
    stageErrors: Array.isArray(safe.stageErrors) ? safe.stageErrors : [],
    artifact: safe.artifact ?? null,
  };
  const lines = [
    formatGithubOutputEntry("verdict", summaryPayload.verdict),
    formatGithubOutputEntry("passed", String(summaryPayload.passed)),
    formatGithubOutputEntry("corrupt-evidence", String(summaryPayload.corruptEvidence)),
    formatGithubOutputEntry("failure-code", safe.failureCode ?? ""),
    formatGithubOutputEntry("axe-passed", String(Boolean(safe.axePassed))),
    formatGithubOutputEntry("lighthouse-passed", String(Boolean(safe.lighthousePassed))),
    formatGithubOutputEntry(
      "blocking-count",
      String(Array.isArray(safe.remainingBlocking) ? safe.remainingBlocking.length : 0),
    ),
    formatGithubOutputEntry(
      "moderate-minor-count",
      String(Array.isArray(safe.moderateMinor) ? safe.moderateMinor.length : 0),
    ),
    formatGithubOutputEntry(
      "applied-waivers-count",
      String(Array.isArray(safe.appliedWaivers) ? safe.appliedWaivers.length : 0),
    ),
    formatGithubOutputEntry("summary-markdown", safe.summaryMarkdown ?? "", true),
    formatGithubOutputEntry("annotations-json", JSON.stringify(safe.annotations ?? [])),
    formatGithubOutputEntry("result-json", JSON.stringify(summaryPayload)),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Parse a strict boolean CLI string (`"true"` / `"false"`).
 *
 * @param {string} val
 * @param {string} flag
 * @returns {boolean}
 */
function parseBooleanFlagValue(val, flag) {
  const lower = String(val ?? "").trim().toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  throw new EvaluatorError(
    `Option '${flag}' expects 'true' or 'false' (got '${String(val)}')`,
    VERIFY_ERROR_CODES.E_INVALID_HANDOFF,
  );
}

/**
 * Parse CLI arguments for `scripts/accessibility/evaluator.js`.
 *
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  const opts = {
    stageGate: false,
    mode: "ui:true",
    classifyResult: "",
    captureResult: "",
    uploadResult: undefined,
    evaluateResult: "",
    evaluatePassed: undefined,
    captureStatus: undefined,
    rationale: undefined,
    driftFilesJson: null,
    classificationError: undefined,
    evaluationJsonPath: null,
    evidenceDir: process.env.RUNNER_TEMP ? path.join(process.env.RUNNER_TEMP, "evidence") : null,
    uploadSucceeded: process.env.UPLOAD_SUCCEEDED !== undefined ? process.env.UPLOAD_SUCCEEDED === "true" : false,
    uploadSucceededExplicit: process.env.UPLOAD_SUCCEEDED !== undefined,
    artifactId: process.env.ARTIFACT_ID ?? "",
    artifactName: process.env.ARTIFACT_NAME ?? "",
    expectedManifestSha256: process.env.MANIFEST_SHA256 ?? "",
    expectedRunId: process.env.GITHUB_RUN_ID ?? "",
    expectedAttempt: process.env.GITHUB_RUN_ATTEMPT ?? "",
    expectedHeadSha: process.env.HEAD_SHA ?? process.env.GITHUB_SHA ?? "",
    governanceCheckoutSucceeded:
      process.env.GOVERNANCE_CHECKOUT_SUCCEEDED !== undefined
        ? process.env.GOVERNANCE_CHECKOUT_SUCCEEDED === "true"
        : true,
    expectedUrls: [],
    configPath: null,
    repository: process.env.GITHUB_REPOSITORY || undefined,
    repoDir: undefined,
    baseRef: process.env.GITHUB_BASE_REF || "main",
    headRef: "HEAD",
    ephemeralPort: undefined,
    canonicalOrigin: undefined,
    now: undefined,
    githubOutput: process.env.GITHUB_OUTPUT || null,
    githubStepSummary: process.env.GITHUB_STEP_SUMMARY || null,
    emitAnnotations: process.env.GITHUB_ACTIONS === "true",
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") {
      opts.help = true;
      continue;
    }
    if (flag === "--stage-gate") {
      opts.stageGate = true;
      continue;
    }
    if (flag === "--emit-annotations") {
      opts.emitAnnotations = true;
      continue;
    }
    const needVal = () => {
      if (i + 1 >= argv.length) {
        throw new EvaluatorError(`Missing value for option '${flag}'`, VERIFY_ERROR_CODES.E_INVALID_HANDOFF);
      }
      i += 1;
      return argv[i];
    };
    switch (flag) {
      case "--evidence-dir":
      case "--evidence-root":
        opts.evidenceDir = path.resolve(needVal());
        break;
      case "--upload-succeeded":
        opts.uploadSucceeded = parseBooleanFlagValue(needVal(), flag);
        opts.uploadSucceededExplicit = true;
        break;
      case "--artifact-id":
        opts.artifactId = needVal();
        break;
      case "--artifact-name":
        opts.artifactName = needVal();
        break;
      case "--manifest-sha256":
        opts.expectedManifestSha256 = needVal();
        break;
      case "--run-id":
        opts.expectedRunId = needVal();
        break;
      case "--attempt":
        opts.expectedAttempt = needVal();
        break;
      case "--head-sha":
        opts.expectedHeadSha = needVal();
        break;
      case "--governance-checkout-succeeded":
        opts.governanceCheckoutSucceeded = parseBooleanFlagValue(needVal(), flag);
        break;
      case "--expected-url":
        opts.expectedUrls.push(needVal());
        break;
      case "--config":
        opts.configPath = path.resolve(needVal());
        break;
      case "--repository":
        opts.repository = needVal();
        break;
      case "--repo":
        opts.repoDir = path.resolve(needVal());
        break;
      case "--base-ref":
        opts.baseRef = needVal();
        break;
      case "--head-ref":
        opts.headRef = needVal();
        break;
      case "--ephemeral-port":
        opts.ephemeralPort = needVal();
        break;
      case "--canonical-origin":
        opts.canonicalOrigin = needVal();
        break;
      case "--now":
        opts.now = needVal();
        break;
      case "--github-output":
        opts.githubOutput = needVal();
        break;
      case "--github-step-summary":
        opts.githubStepSummary = needVal();
        break;
      case "--mode":
        opts.mode = needVal();
        break;
      case "--classify-result":
        opts.classifyResult = needVal();
        break;
      case "--capture-result":
        opts.captureResult = needVal();
        break;
      case "--upload-result":
        opts.uploadResult = needVal();
        break;
      case "--evaluate-result":
        opts.evaluateResult = needVal();
        break;
      case "--evaluate-passed":
        opts.evaluatePassed = parseBooleanFlagValue(needVal(), flag);
        break;
      case "--capture-status":
        opts.captureStatus = needVal();
        break;
      case "--rationale":
        opts.rationale = needVal();
        break;
      case "--drift-files-json":
        opts.driftFilesJson = needVal();
        break;
      case "--classification-error":
        opts.classificationError = needVal();
        break;
      case "--evaluation-json":
        opts.evaluationJsonPath = path.resolve(needVal());
        break;
      default:
        throw new EvaluatorError(`Unknown CLI option '${flag}'`, VERIFY_ERROR_CODES.E_INVALID_HANDOFF);
    }
  }
  return opts;
}

/**
 * CLI entrypoint for `node scripts/accessibility/evaluator.js` (`A11Y-10.3`, `A11Y-1.10`).
 *
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);

  if (opts.help) {
    process.stdout.write(
      "Usage: evaluator.js --evidence-dir <dir> --upload-succeeded <bool> --artifact-id <id> --manifest-sha256 <hex> --run-id <id> --attempt <n> --head-sha <sha> [--expected-url <url> | --config <path>] [--repository <owner/repo>] [--repo <dir>] [--base-ref <ref>] [--ephemeral-port <port>] [--github-output <path>] [--github-step-summary <path>]\n",
    );
    return 0;
  }

  let result;
  if (opts.stageGate) {
    const evaluation = opts.evaluationJsonPath
      ? parseSafeJson(readRegularFileSafe(opts.evaluationJsonPath).toString("utf8"), "evaluation-json")
      : undefined;
    if (evaluation !== undefined && !isPlainObject(evaluation)) {
      throw new EvaluatorError(
        "Option '--evaluation-json' must resolve to a JSON object",
        VERIFY_ERROR_CODES.E_CORRUPT_MANIFEST,
      );
    }
    const driftFiles =
      opts.driftFilesJson !== null ? parseSafeJson(opts.driftFilesJson, "drift-files-json") : undefined;
    if (driftFiles !== undefined && !Array.isArray(driftFiles)) {
      throw new EvaluatorError(
        "Option '--drift-files-json' must be a JSON array",
        VERIFY_ERROR_CODES.E_INVALID_HANDOFF,
      );
    }
    result = evaluateStageGate({
      mode: opts.mode,
      classifyResult: opts.classifyResult,
      captureResult: opts.captureResult,
      uploadSucceeded: opts.uploadSucceededExplicit ? opts.uploadSucceeded : undefined,
      uploadResult: opts.uploadResult,
      governanceCheckoutSucceeded: opts.governanceCheckoutSucceeded,
      captureStatus: opts.captureStatus,
      evaluateResult: opts.evaluateResult,
      evaluatePassed: opts.evaluatePassed,
      evaluation,
      rationale: opts.rationale,
      driftFiles,
      classificationError: opts.classificationError,
    });
  } else {
    let configUrls = null;
    if (opts.configPath) {
      const cfgRaw = readRegularFileSafe(opts.configPath).toString("utf8");
      const classified = validateA11yConfig(cfgRaw);
      if (classified.mode !== "ui:true" || !classified.valid || !classified.config) {
        throw new EvaluatorError(
          `Cannot evaluate non-UI or invalid .a11y.yml config: ${classified.error || classified.mode}`,
          VERIFY_ERROR_CODES.E_INVALID_HANDOFF,
        );
      }
      configUrls = classified.config.urls;
    }
    const expectedUrls = opts.expectedUrls.length > 0 ? opts.expectedUrls : configUrls;

    result = await evaluateEvidence({
      evidenceDir: opts.evidenceDir,
      uploadSucceeded: opts.uploadSucceeded,
      artifactId: opts.artifactId,
      artifactName: opts.artifactName,
      expectedManifestSha256: opts.expectedManifestSha256,
      expectedRunId: opts.expectedRunId,
      expectedAttempt: opts.expectedAttempt,
      expectedHeadSha: opts.expectedHeadSha,
      governanceCheckoutSucceeded: opts.governanceCheckoutSucceeded,
      expectedUrls,
      repository: opts.repository,
      repoDir: opts.repoDir,
      baseRef: opts.baseRef,
      headRef: opts.headRef,
      ephemeralPort: opts.ephemeralPort,
      canonicalOrigin: opts.canonicalOrigin,
      now: opts.now,
    });
  }

  if (opts.githubOutput) {
    writeGithubOutputSafe(opts.githubOutput, formatEvaluatorGithubOutputs(result));
  }
  if (opts.githubStepSummary) {
    writeGithubOutputSafe(opts.githubStepSummary, `${result.summaryMarkdown}\n`);
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (opts.emitAnnotations && Array.isArray(result.annotations)) {
    for (const line of result.annotations) {
      process.stdout.write(`${line}\n`);
    }
  }

  return result.passed ? 0 : 1;
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`${msg}\n`);
      process.exitCode = 1;
    });
}
