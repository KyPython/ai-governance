/**
 * Accessibility enforcement — §4 scoped, time-boxed waivers.
 *
 * Pure ESM, zero external dependencies (Node 22 built-ins only).
 * Implements A11Y-4.1, A11Y-4.2, A11Y-4.3, and A11Y-4.4.
 */

import { classifyRepository, parseYaml, readBaseExemptions } from "./classify.js";
import { UrlValidationError, normalizeTargetUrl } from "./url-validate.js";

export const REQUIRED_WAIVER_FIELDS = Object.freeze([
  "repository",
  "url",
  "rule",
  "reason",
  "approver",
  "created",
  "expires",
]);

const ALLOWED_WAIVER_KEYS = new Set(REQUIRED_WAIVER_FIELDS);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const OWNER_SEGMENT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const AXE_RULE_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

const DISALLOWED_RULE_PLACEHOLDERS = new Set([
  "all",
  "any",
  "none",
  "global",
  "wildcard",
  "everything",
  "default",
  "na",
  "n-a",
  "tbd",
  "todo",
]);

const DISALLOWED_APPROVER_PLACEHOLDERS = new Set([
  "tbd",
  "todo",
  "none",
  "na",
  "n/a",
  "unknown",
  "placeholder",
  "pending",
  "anyone",
  "any",
  "all",
  "nobody",
  "null",
  "undefined",
  "auto",
  "automated",
  "bot",
  "system",
  "ci",
  "anonymous",
  "anon",
  "xxx",
]);

/**
 * Error thrown when waiver configuration or evaluation inputs are invalid.
 */
export class WaiverValidationError extends Error {
  /**
   * @param {string} message
   * @param {string} [code="ERR_INVALID_WAIVER"]
   */
  constructor(message, code = "ERR_INVALID_WAIVER") {
    super(message);
    this.name = "WaiverValidationError";
    this.code = code;
  }
}

/**
 * Return true if `val` is a plain object (`Object.prototype` or `null` prototype).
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
 * Read the first defined own property matching `keys` without traversing prototypes.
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
 * Safely convert an unknown value to string without throwing on null-prototype objects.
 * @param {unknown} val
 * @returns {string}
 */
function safeToString(val) {
  if (val === null || val === undefined) {
    return "";
  }
  if (typeof val === "string") {
    return val;
  }
  try {
    return String(val);
  } catch {
    return "[unprintable]";
  }
}

/**
 * Verify an object contains no forbidden prototype-pollution own properties.
 * @param {Record<string, unknown>} obj
 * @param {string} contextLabel
 */
function assertNoForbiddenKeys(obj, contextLabel) {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new WaiverValidationError(
        `${contextLabel} contains forbidden key '${key}'`,
        "ERR_FORBIDDEN_KEY",
      );
    }
  }
}

/**
 * Parse and validate an `owner/repo` GitHub repository identifier.
 * @param {unknown} rawRepo
 * @param {string} [label="repository"]
 * @returns {string}
 */
function validateRepositorySlug(rawRepo, label = "repository") {
  if (typeof rawRepo !== "string" || CONTROL_CHAR_RE.test(rawRepo)) {
    throw new WaiverValidationError(`${label} must be a valid 'owner/repo' string`, "ERR_INVALID_REPOSITORY");
  }
  if (rawRepo !== rawRepo.trim() || /\s/.test(rawRepo)) {
    throw new WaiverValidationError(`${label} must not contain whitespace`, "ERR_INVALID_REPOSITORY");
  }
  const slashIdx = rawRepo.indexOf("/");
  if (slashIdx <= 0 || slashIdx !== rawRepo.lastIndexOf("/")) {
    throw new WaiverValidationError(`${label} must match exact 'owner/repo' format`, "ERR_INVALID_REPOSITORY");
  }
  const owner = rawRepo.slice(0, slashIdx);
  const repo = rawRepo.slice(slashIdx + 1);
  if (
    !OWNER_SEGMENT_RE.test(owner) ||
    owner.includes("..") ||
    !REPO_SEGMENT_RE.test(repo) ||
    repo === "." ||
    repo === ".." ||
    repo.includes("..")
  ) {
    throw new WaiverValidationError(`${label} '${rawRepo}' is not a valid exact 'owner/repo'`, "ERR_INVALID_REPOSITORY");
  }
  return rawRepo;
}

/**
 * Validate an exact non-blanket local target URL and return its normalized href.
 * Rejects globs (`*`), trailing empty `?` globs, relative paths, external hosts,
 * and non-HTTP schemes via `normalizeTargetUrl`.
 *
 * @param {unknown} rawUrl
 * @returns {string}
 */
function validateWaiverUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    throw new WaiverValidationError("url must be a non-empty local HTTP URL string", "ERR_INVALID_WAIVER_URL");
  }
  if (rawUrl.includes("*")) {
    throw new WaiverValidationError(`url '${rawUrl}' must not contain wildcard '*'`, "ERR_BLANKET_WAIVER_URL");
  }
  const hashIdx = rawUrl.indexOf("#");
  const beforeHash = hashIdx === -1 ? rawUrl : rawUrl.slice(0, hashIdx);
  if (beforeHash.endsWith("?")) {
    throw new WaiverValidationError(`url '${rawUrl}' must not end with a bare '?'`, "ERR_BLANKET_WAIVER_URL");
  }

  let normalized;
  try {
    normalized = normalizeTargetUrl(rawUrl);
  } catch (err) {
    const detail = err instanceof UrlValidationError ? err.message : String(err);
    throw new WaiverValidationError(`invalid waiver url '${rawUrl}': ${detail}`, "ERR_INVALID_WAIVER_URL");
  }

  return normalized;
}

/**
 * Validate an exact axe-core rule ID string, rejecting globs, regexes, whitespace,
 * and blanket placeholder names like `all`.
 *
 * @param {unknown} rawRule
 * @returns {string}
 */
function validateWaiverRule(rawRule) {
  if (typeof rawRule !== "string") {
    throw new WaiverValidationError("rule must be an exact axe rule ID string", "ERR_INVALID_WAIVER_RULE");
  }
  if (!AXE_RULE_ID_RE.test(rawRule) || DISALLOWED_RULE_PLACEHOLDERS.has(rawRule)) {
    throw new WaiverValidationError(
      `rule '${rawRule}' must be an exact axe rule ID (no wildcards, regexes, whitespace, or placeholders)`,
      "ERR_INVALID_WAIVER_RULE",
    );
  }
  return rawRule;
}

/**
 * Validate a non-empty human approver identifier, rejecting bots and placeholders.
 *
 * @param {unknown} rawApprover
 * @returns {string}
 */
function validateApprover(rawApprover) {
  if (typeof rawApprover !== "string" || CONTROL_CHAR_RE.test(rawApprover)) {
    throw new WaiverValidationError("approver must be a non-empty human identifier string", "ERR_INVALID_APPROVER");
  }
  const trimmed = rawApprover.trim();
  if (!trimmed || !/[A-Za-z0-9]/.test(trimmed)) {
    throw new WaiverValidationError("approver must be a non-empty human identifier", "ERR_INVALID_APPROVER");
  }
  if (/[*?]/.test(trimmed) || /\[bot\]$/i.test(trimmed)) {
    throw new WaiverValidationError(`approver '${trimmed}' must name a human approver, not a pattern or bot`, "ERR_INVALID_APPROVER");
  }
  if (DISALLOWED_APPROVER_PLACEHOLDERS.has(trimmed.toLowerCase())) {
    throw new WaiverValidationError(`approver '${trimmed}' cannot be a placeholder value`, "ERR_INVALID_APPROVER");
  }
  return trimmed;
}

/**
 * Validate a real Gregorian UTC calendar date (`year`, `month`, `day`).
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @returns {boolean}
 */
function isRealCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/**
 * Parse a strict ISO calendar date (`YYYY-MM-DD`) or timezone-qualified ISO-8601
 * timestamp into UTC epoch milliseconds, rejecting calendar rollovers like `2026-02-30`.
 *
 * @param {unknown} rawDate
 * @param {string} fieldName
 * @returns {{ iso: string, epochMs: number }}
 */
function parseStrictIsoDateTime(rawDate, fieldName) {
  if (typeof rawDate !== "string") {
    throw new WaiverValidationError(`${fieldName} must be an ISO date or timestamp string`, "ERR_INVALID_DATE");
  }
  const value = rawDate.trim();
  if (!value || value !== rawDate) {
    throw new WaiverValidationError(`${fieldName} must be a trimmed ISO date or timestamp`, "ERR_INVALID_DATE");
  }

  const dateMatch = ISO_DATE_RE.exec(value);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    if (!isRealCalendarDate(year, month, day)) {
      throw new WaiverValidationError(`${fieldName} '${value}' is not a valid calendar date`, "ERR_INVALID_DATE");
    }
    return { iso: value, epochMs: Date.UTC(year, month - 1, day) };
  }

  const tsMatch = ISO_TIMESTAMP_RE.exec(value);
  if (tsMatch) {
    const year = Number(tsMatch[1]);
    const month = Number(tsMatch[2]);
    const day = Number(tsMatch[3]);
    const hour = Number(tsMatch[4]);
    const minute = Number(tsMatch[5]);
    const second = Number(tsMatch[6]);
    const frac = tsMatch[7] ?? "";
    const tzToken = tsMatch[8];

    if (!isRealCalendarDate(year, month, day)) {
      throw new WaiverValidationError(`${fieldName} '${value}' has an invalid calendar date`, "ERR_INVALID_DATE");
    }
    if (hour > 23 || minute > 59 || second > 59) {
      throw new WaiverValidationError(`${fieldName} '${value}' has an invalid time component`, "ERR_INVALID_DATE");
    }

    let offsetMinutes = 0;
    if (tzToken !== "Z") {
      const sign = tsMatch[9] === "-" ? -1 : 1;
      const tzH = Number(tsMatch[10]);
      const tzM = Number(tsMatch[11]);
      if (tzH > 23 || tzM > 59) {
        throw new WaiverValidationError(`${fieldName} '${value}' has an invalid timezone offset`, "ERR_INVALID_DATE");
      }
      offsetMinutes = sign * (tzH * 60 + tzM);
    }

    const millis = Number(frac.padEnd(3, "0").slice(0, 3));
    const epochMs = Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMinutes * 60_000;
    return { iso: value, epochMs };
  }

  throw new WaiverValidationError(
    `${fieldName} '${value}' must be YYYY-MM-DD or timezone-qualified ISO-8601 timestamp`,
    "ERR_INVALID_DATE",
  );
}

/**
 * Resolve injected or default UTC evaluation timestamp into epoch milliseconds.
 * @param {Date | string | undefined} now
 * @returns {number}
 */
function resolveNowMs(now = new Date()) {
  if (now instanceof Date) {
    const ms = now.getTime();
    if (!Number.isFinite(ms)) {
      throw new WaiverValidationError("now must be a valid Date", "ERR_INVALID_NOW");
    }
    return ms;
  }
  if (typeof now === "string") {
    return parseStrictIsoDateTime(now, "now").epochMs;
  }
  throw new WaiverValidationError("now must be a valid Date or ISO date/timestamp string", "ERR_INVALID_NOW");
}

/**
 * Validate a single §4 waiver entry against strict schema, blanket rejection, and expiry.
 *
 * @param {unknown} rawEntry
 * @param {{ index?: number, nowMs: number }} context
 * @returns {{
 *   repository: string,
 *   repositoryNormalized: string,
 *   url: string,
 *   normalizedUrl: string,
 *   rule: string,
 *   reason: string,
 *   approver: string,
 *   created: string,
 *   createdMs: number,
 *   expires: string,
 *   expiresMs: number
 * }}
 */
function validateWaiverEntry(rawEntry, { index = 0, nowMs, expectedRepositoryNormalized = null }) {
  const prefix = `exemption[${index}]`;
  if (!isPlainObject(rawEntry)) {
    throw new WaiverValidationError(`${prefix} must be a plain YAML mapping object`, "ERR_MALFORMED_ENTRY");
  }
  assertNoForbiddenKeys(rawEntry, prefix);

  for (const key of Object.keys(rawEntry)) {
    if (key === "scope") {
      throw new WaiverValidationError(
        `${prefix} legacy blanket 'scope' field is not permitted; use exact repository, url, and rule`,
        "ERR_BLANKET_SCOPE",
      );
    }
    if (!ALLOWED_WAIVER_KEYS.has(key)) {
      throw new WaiverValidationError(`${prefix} contains unrecognized field '${key}'`, "ERR_UNKNOWN_FIELD");
    }
  }

  const missing = REQUIRED_WAIVER_FIELDS.filter(
    (field) => !Object.hasOwn(rawEntry, field) || rawEntry[field] === undefined || rawEntry[field] === null,
  );
  if (missing.length > 0) {
    throw new WaiverValidationError(
      `${prefix} missing required field(s): ${missing.join(", ")}`,
      "ERR_MISSING_FIELD",
    );
  }

  const repository = validateRepositorySlug(rawEntry.repository, `${prefix}.repository`);
  const repositoryNormalized = repository.toLowerCase();
  if (expectedRepositoryNormalized && repositoryNormalized !== expectedRepositoryNormalized) {
    throw new WaiverValidationError(
      `${prefix}.repository '${repository}' does not match expected repository '${expectedRepositoryNormalized}'`,
      "ERR_REPOSITORY_MISMATCH",
    );
  }
  const normalizedUrl = validateWaiverUrl(rawEntry.url);
  const rule = validateWaiverRule(rawEntry.rule);

  if (typeof rawEntry.reason !== "string" || CONTROL_CHAR_RE.test(rawEntry.reason) || rawEntry.reason.trim().length === 0) {
    throw new WaiverValidationError(`${prefix}.reason must be a non-empty string`, "ERR_INVALID_REASON");
  }
  const reason = rawEntry.reason.trim();
  const approver = validateApprover(rawEntry.approver);

  const createdParsed = parseStrictIsoDateTime(rawEntry.created, `${prefix}.created`);
  const expiresParsed = parseStrictIsoDateTime(rawEntry.expires, `${prefix}.expires`);

  if (expiresParsed.epochMs < createdParsed.epochMs) {
    throw new WaiverValidationError(
      `${prefix} has expires '${expiresParsed.iso}' earlier than created '${createdParsed.iso}'`,
      "ERR_INVALID_DATE_RANGE",
    );
  }

  if (expiresParsed.epochMs <= nowMs) {
    throw new WaiverValidationError(
      `${prefix} expired at ${expiresParsed.iso} (rule '${rule}' on ${normalizedUrl})`,
      "ERR_EXPIRED_WAIVER",
    );
  }

  return {
    repository,
    repositoryNormalized,
    url: String(rawEntry.url),
    normalizedUrl,
    rule,
    reason,
    approver,
    created: createdParsed.iso,
    createdMs: createdParsed.epochMs,
    expires: expiresParsed.iso,
    expiresMs: expiresParsed.epochMs,
  };
}

/**
 * Parse and validate `.a11y-exempt.yml` text (or pre-parsed plain object) against §4 rules.
 * Missing base `.a11y-exempt.yml` (`null` / `undefined`) cleanly yields empty active waivers.
 * Any present file that is empty, unparseable, schema-invalid, blanket, or has expired
 * entries fails closed (`ok: false`, `valid: false`).
 *
 * @param {string | Record<string, unknown> | null | undefined} input
 * @param {{ now?: Date | string, expectedRepository?: string }} [options]
 */
export function validateWaivers(input, options = {}) {
  const nowMs = resolveNowMs(options?.now);
  const expectedRepositoryNormalized =
    options?.expectedRepository !== undefined && options.expectedRepository !== null
      ? validateRepositorySlug(options.expectedRepository, "expectedRepository").toLowerCase()
      : null;

  if (input === null || input === undefined) {
    return {
      ok: true,
      valid: true,
      exists: false,
      active: [],
      waivers: [],
      rejected: [],
      expired: [],
      errors: [],
    };
  }

  let doc;
  if (typeof input === "string") {
    if (input.trim() === "") {
      const msg = "invalid .a11y-exempt.yml: present exemption file must declare 'exemptions: []' or waiver entries";
      return {
        ok: false,
        valid: false,
        exists: true,
        active: [],
        waivers: [],
        rejected: [],
        expired: [],
        errors: [msg],
      };
    }
    try {
      doc = parseYaml(input);
    } catch (err) {
      const msg = `invalid .a11y-exempt.yml YAML: ${err instanceof Error ? err.message : String(err)}`;
      return {
        ok: false,
        valid: false,
        exists: true,
        active: [],
        waivers: [],
        rejected: [],
        expired: [],
        errors: [msg],
      };
    }
  } else if (isPlainObject(input)) {
    doc = input;
  } else {
    return {
      ok: false,
      valid: false,
      exists: true,
      active: [],
      waivers: [],
      rejected: [],
      expired: [],
      errors: ["invalid .a11y-exempt.yml: root must be a YAML mapping"],
    };
  }

  try {
    if (!isPlainObject(doc)) {
      throw new WaiverValidationError("invalid .a11y-exempt.yml: root must be a plain YAML mapping", "ERR_INVALID_ROOT");
    }
    assertNoForbiddenKeys(doc, ".a11y-exempt.yml");

    const topKeys = Object.keys(doc);
    for (const key of topKeys) {
      if (key !== "exemptions") {
        throw new WaiverValidationError(
          `invalid .a11y-exempt.yml: unrecognized top-level key '${key}'`,
          "ERR_UNKNOWN_TOP_LEVEL_KEY",
        );
      }
    }
    if (!Object.hasOwn(doc, "exemptions") || !Array.isArray(doc.exemptions)) {
      throw new WaiverValidationError(
        "invalid .a11y-exempt.yml: top-level 'exemptions' must be a list",
        "ERR_MISSING_EXEMPTIONS_LIST",
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      valid: false,
      exists: true,
      active: [],
      waivers: [],
      rejected: [],
      expired: [],
      errors: [msg],
    };
  }

  const active = [];
  const rejected = [];
  const expired = [];
  const errors = [];

  for (let i = 0; i < doc.exemptions.length; i += 1) {
    const rawEntry = doc.exemptions[i];
    try {
      const validated = validateWaiverEntry(rawEntry, {
        index: i,
        nowMs,
        expectedRepositoryNormalized,
      });
      active.push(validated);
    } catch (err) {
      const code = err instanceof WaiverValidationError ? err.code : "ERR_INVALID_WAIVER";
      const message = err instanceof Error ? err.message : String(err);
      const rejection = { index: i, code, error: message };
      rejected.push(rejection);
      if (code === "ERR_EXPIRED_WAIVER") {
        expired.push(rejection);
      }
      errors.push(message);
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    valid: ok,
    exists: true,
    active,
    waivers: active,
    rejected,
    expired,
    errors,
  };
}

/**
 * Build structured A11Y-4.1 owner-approval metadata for `.a11y-exempt.yml` diffs.
 * @param {boolean} exemptFileChanged
 */
function buildExemptApprovalStatus(exemptFileChanged) {
  if (exemptFileChanged) {
    return {
      exemptFileChanged: true,
      requiresOwnerApproval: true,
      approvalRequirement: {
        required: true,
        criterion: "A11Y-4.1",
        specId: "OSA",
        codeownersSufficient: false,
        status: "UNVERIFIABLE_APPROVER",
        reason:
          "Changes to .a11y-exempt.yml require authenticated owner approval (Spec ID: OSA / A11Y-4.1), not CODEOWNERS alone.",
      },
    };
  }
  return {
    exemptFileChanged: false,
    requiresOwnerApproval: false,
    approvalRequirement: {
      required: false,
      criterion: "A11Y-4.1",
      specId: "OSA",
      codeownersSufficient: false,
      status: "NOT_APPLICABLE",
      reason: null,
    },
  };
}

/**
 * Determine whether `.a11y-exempt.yml` changed in a PR diff and surface A11Y-4.1
 * owner-approval requirements (`Spec ID: OSA`, never CODEOWNERS alone).
 *
 * @param {{
 *   changedFiles?: string[] | null,
 *   exemptChanged?: boolean,
 *   repoDir?: string,
 *   baseRef?: string,
 *   headRef?: string
 * }} [options]
 */
export function assessExemptFileChange({
  changedFiles = null,
  exemptChanged = undefined,
  repoDir = process.cwd(),
  baseRef = "main",
  headRef = undefined,
} = {}) {
  if (exemptChanged === true) {
    return buildExemptApprovalStatus(true);
  }
  if (Array.isArray(changedFiles)) {
    const hasExemptDiff = changedFiles.some(
      (f) => typeof f === "string" && f.replace(/\\/g, "/").replace(/^\.\//, "") === ".a11y-exempt.yml",
    );
    return buildExemptApprovalStatus(hasExemptDiff);
  }
  if (headRef !== undefined && headRef !== null) {
    const classification = classifyRepository({ repoDir, baseRef, headRef });
    const hasExemptDiff =
      Boolean(classification.requiresOwnerProof && classification.reasons?.includes("exempt-file-changed")) ||
      (Array.isArray(classification.changedFiles) && classification.changedFiles.includes(".a11y-exempt.yml"));
    return buildExemptApprovalStatus(hasExemptDiff);
  }
  return buildExemptApprovalStatus(Boolean(exemptChanged));
}

/**
 * Read active `.a11y-exempt.yml` waivers strictly from `origin/<base_ref>` tip via
 * `classify.js` (ignoring PR head, working tree, and stale `pull_request.base.sha`),
 * validate against §4 rules, and surface A11Y-4.1 approval status when `.a11y-exempt.yml`
 * changed in the PR diff.
 *
 * @param {{
 *   repoDir?: string,
 *   baseRef?: string,
 *   headRef?: string,
 *   changedFiles?: string[] | null,
 *   exemptChanged?: boolean,
 *   now?: Date | string,
 *   expectedRepository?: string
 * }} [options]
 */
export function loadBaseWaivers({
  repoDir = process.cwd(),
  baseRef = "main",
  headRef = undefined,
  changedFiles = undefined,
  exemptChanged = undefined,
  now = new Date(),
  expectedRepository = undefined,
} = {}) {
  let baseExemptions;
  let approvalStatus;

  if (headRef !== undefined && headRef !== null && changedFiles === undefined && exemptChanged === undefined) {
    const classification = classifyRepository({ repoDir, baseRef, headRef });
    baseExemptions = classification.baseExemptions;
    const hasExemptDiff =
      Array.isArray(classification.changedFiles) && classification.changedFiles.includes(".a11y-exempt.yml");
    approvalStatus = buildExemptApprovalStatus(hasExemptDiff);
  } else {
    baseExemptions = readBaseExemptions({ repoDir, baseRef });
    approvalStatus = assessExemptFileChange({ changedFiles, exemptChanged });
  }

  const validation = validateWaivers(baseExemptions.exists ? baseExemptions.content : null, {
    now,
    expectedRepository,
  });

  return {
    ...validation,
    exists: baseExemptions.exists,
    source: baseExemptions.displayRef,
    ref: baseExemptions.ref,
    commitSha: baseExemptions.commitSha,
    rawContent: baseExemptions.content,
    ...approvalStatus,
  };
}

const BLOCKING_IMPACTS = new Set(["critical", "serious"]);
const ADVISORY_IMPACTS = new Set(["moderate", "minor"]);

/**
 * Validate an ephemeral loopback port (`1..65535`) safely without coercing null-prototype objects.
 * @param {number | string} port
 * @returns {string}
 */
function parseEphemeralPort(port) {
  const raw = typeof port === "number" ? String(port) : typeof port === "string" ? port.trim() : "";
  if (!/^\d+$/.test(raw)) {
    throw new WaiverValidationError("ephemeralPort must be an integer between 1 and 65535", "ERR_INVALID_PORT");
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new WaiverValidationError("ephemeralPort must be between 1 and 65535", "ERR_INVALID_PORT");
  }
  return String(num);
}

/**
 * Canonicalize a runtime/scanned local URL, rewriting an ephemeral container loopback
 * port back to `canonicalOrigin` while preserving path, query string, and hash route.
 * When `ephemeralPort` is supplied, only URLs matching `ephemeralPort` or `canonicalOrigin`
 * are rewritten to `canonicalOrigin`.
 *
 * @param {string} rawUrl
 * @param {{ canonicalOrigin?: string | null, ephemeralPort?: number | string | null }} [options]
 * @returns {string}
 */
export function canonicalizeRuntimeUrl(rawUrl, options = {}) {
  const { canonicalOrigin = undefined, ephemeralPort = undefined } = options ?? {};

  let normalizedActual;
  try {
    normalizedActual = normalizeTargetUrl(rawUrl);
  } catch (err) {
    const msg = err instanceof UrlValidationError ? err.message : String(err);
    throw new WaiverValidationError(`invalid runtime URL: ${msg}`, "ERR_INVALID_RUNTIME_URL");
  }

  if (canonicalOrigin === undefined || canonicalOrigin === null) {
    if (ephemeralPort !== undefined && ephemeralPort !== null) {
      parseEphemeralPort(ephemeralPort);
    }
    return normalizedActual;
  }

  let canonicalOriginHref;
  try {
    canonicalOriginHref = normalizeTargetUrl(canonicalOrigin);
  } catch (err) {
    const msg = err instanceof UrlValidationError ? err.message : String(err);
    throw new WaiverValidationError(`invalid canonicalOrigin: ${msg}`, "ERR_INVALID_CANONICAL_ORIGIN");
  }

  if (ephemeralPort !== undefined && ephemeralPort !== null) {
    const expectedPort = parseEphemeralPort(ephemeralPort);
    const parsedActual = new URL(normalizedActual);
    const parsedCanonical = new URL(canonicalOriginHref);
    const actualPort = parsedActual.port || "80";
    if (actualPort !== expectedPort && parsedActual.origin !== parsedCanonical.origin) {
      return normalizedActual;
    }
  }

  return normalizeTargetUrl(rawUrl, canonicalOriginHref);
}

/**
 * Resolve waiver input (validation result, raw array, or YAML string) while re-enforcing
 * strict §4 validation and expiry checks against `nowMs`.
 *
 * @param {{ waivers?: unknown, baseExemptionsYaml?: string | null, nowMs: number }} params
 */
function resolveValidatedWaivers({ waivers, baseExemptionsYaml, nowMs }) {
  const nowDate = new Date(nowMs);

  if (baseExemptionsYaml !== undefined) {
    return validateWaivers(baseExemptionsYaml, { now: nowDate });
  }
  if (waivers === null || waivers === undefined) {
    return validateWaivers(null, { now: nowDate });
  }
  if (typeof waivers === "string") {
    return validateWaivers(waivers, { now: nowDate });
  }
  if (Array.isArray(waivers)) {
    return validateWaivers({ exemptions: waivers }, { now: nowDate });
  }
  if (isPlainObject(waivers)) {
    assertNoForbiddenKeys(waivers, "waivers");
    if (Object.hasOwn(waivers, "exemptions")) {
      return validateWaivers(waivers, { now: nowDate });
    }
    if (Object.hasOwn(waivers, "active") && Array.isArray(waivers.active)) {
      const revalidated = validateWaivers(
        {
          exemptions: waivers.active.map((entry) => {
            if (!isPlainObject(entry)) {
              return entry;
            }
            assertNoForbiddenKeys(entry, "waivers.active[]");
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
        { now: nowDate },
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

  throw new WaiverValidationError(
    "waivers must be a validateWaivers/loadBaseWaivers result, array of entries, or YAML string",
    "ERR_INVALID_WAIVER_INPUT",
  );
}

/**
 * Validate `canonicalOrigin` and `ephemeralPort` options upfront so invalid
 * boundaries always fail closed even on empty lists.
 * @param {{ canonicalOrigin?: string | null, ephemeralPort?: number | string | null }} [options]
 */
function validateOriginAndPortOptions(options = {}) {
  const { canonicalOrigin = undefined, ephemeralPort = undefined } = options ?? {};
  if (canonicalOrigin !== undefined && canonicalOrigin !== null) {
    try {
      normalizeTargetUrl(canonicalOrigin);
    } catch (err) {
      const msg = err instanceof UrlValidationError ? err.message : String(err);
      throw new WaiverValidationError(`invalid canonicalOrigin: ${msg}`, "ERR_INVALID_CANONICAL_ORIGIN");
    }
  }
  if (ephemeralPort !== undefined && ephemeralPort !== null) {
    parseEphemeralPort(ephemeralPort);
  }
}

/**
 * Derive an entry-level canonicalOrigin if global canonicalOrigin was omitted.
 * @param {Record<string, unknown>} urlEntry
 * @param {string | null | undefined} globalCanonicalOrigin
 * @returns {string | null | undefined}
 */
function deriveEntryCanonicalOrigin(urlEntry, globalCanonicalOrigin) {
  if (globalCanonicalOrigin !== undefined && globalCanonicalOrigin !== null) {
    return globalCanonicalOrigin;
  }
  const entryOrigin = ownProp(urlEntry, "canonicalOrigin");
  if (typeof entryOrigin === "string") {
    return entryOrigin;
  }
  const declared = ownProp(urlEntry, "declaredUrl", "canonicalUrl");
  if (typeof declared === "string") {
    try {
      const normalized = normalizeTargetUrl(declared);
      return new URL(normalized).origin;
    } catch (err) {
      const msg = err instanceof UrlValidationError ? err.message : safeToString(err);
      throw new WaiverValidationError(`invalid declaredUrl: ${msg}`, "ERR_INVALID_CANONICAL_ORIGIN");
    }
  }
  return undefined;
}

/**
 * Extract raw axe violations from either `perUrlResults` or flat `findings`.
 *
 * @param {{
 *   findings?: unknown[] | null,
 *   perUrlResults?: unknown[] | null,
 *   canonicalOrigin?: string | null
 * }} params
 * @returns {Array<{ raw: Record<string, unknown>, fallbackUrl: unknown, canonicalOrigin: string | null | undefined }>}
 */
function collectRawFindings({ findings, perUrlResults, canonicalOrigin }) {
  const collected = [];

  if (perUrlResults !== undefined && perUrlResults !== null) {
    if (!Array.isArray(perUrlResults)) {
      throw new WaiverValidationError("perUrlResults must be an array", "ERR_INVALID_RESULTS");
    }
    for (let i = 0; i < perUrlResults.length; i += 1) {
      const entry = perUrlResults[i];
      if (!isPlainObject(entry)) {
        throw new WaiverValidationError(`perUrlResults[${i}] must be a plain object`, "ERR_INVALID_RESULTS");
      }
      assertNoForbiddenKeys(entry, `perUrlResults[${i}]`);

      const fallbackUrl = ownProp(entry, "actualUrl", "url", "targetUrl", "requestedUrl");
      const entryOrigin = deriveEntryCanonicalOrigin(entry, canonicalOrigin);

      let list;
      const axeVal = ownProp(entry, "axe");
      if (isPlainObject(axeVal)) {
        assertNoForbiddenKeys(axeVal, `perUrlResults[${i}].axe`);
        if (!Array.isArray(axeVal.violations)) {
          throw new WaiverValidationError(
            `perUrlResults[${i}].axe.violations must be an array`,
            "ERR_INVALID_RESULTS",
          );
        }
        list = axeVal.violations;
      } else if (Array.isArray(axeVal)) {
        list = axeVal;
      } else if (axeVal !== undefined) {
        throw new WaiverValidationError(
          `perUrlResults[${i}].axe must be an object with violations[] or an array`,
          "ERR_INVALID_RESULTS",
        );
      } else if (Array.isArray(ownProp(entry, "violations"))) {
        list = entry.violations;
      } else if (Array.isArray(ownProp(entry, "findings"))) {
        list = entry.findings;
      } else {
        list = [];
      }

      for (const item of list) {
        collected.push({ raw: item, fallbackUrl, canonicalOrigin: entryOrigin });
      }
    }
  }

  if (findings !== undefined && findings !== null) {
    if (!Array.isArray(findings)) {
      throw new WaiverValidationError("findings must be an array", "ERR_INVALID_FINDINGS");
    }
    for (const item of findings) {
      collected.push({ raw: item, fallbackUrl: undefined, canonicalOrigin });
    }
  }

  return collected;
}

/**
 * Normalize axe `nodes` and `nodeCount` safely.
 * @param {Record<string, unknown>} raw
 * @returns {{ nodes: unknown[], nodeCount: number }}
 */
function normalizeFindingNodes(raw) {
  if (Array.isArray(raw.nodes)) {
    return { nodes: raw.nodes, nodeCount: raw.nodes.length };
  }
  if (typeof raw.nodeCount === "number" && Number.isInteger(raw.nodeCount) && raw.nodeCount >= 0) {
    return { nodes: [], nodeCount: raw.nodeCount };
  }
  if (typeof raw.nodes === "number" && Number.isInteger(raw.nodes) && raw.nodes >= 0) {
    return { nodes: [], nodeCount: raw.nodes };
  }
  return { nodes: [], nodeCount: 0 };
}

/**
 * Normalize a raw axe finding and resolve its canonical local URL.
 * Malformed findings remain unwaivable and blocking so the gate fails closed.
 *
 * @param {{ raw: unknown, fallbackUrl: unknown, canonicalOrigin: string | null | undefined }} item
 * @param {number | string | null | undefined} ephemeralPort
 */
function normalizeSingleFinding(item, ephemeralPort) {
  const { raw, fallbackUrl, canonicalOrigin } = item;
  if (!isPlainObject(raw)) {
    return {
      rule: null,
      ruleValid: false,
      ruleError: "finding must be a plain object",
      impact: null,
      rawUrl: String(fallbackUrl ?? ""),
      normalizedUrl: null,
      urlError: "finding must be a plain object",
      nodes: [],
      nodeCount: 0,
    };
  }
  assertNoForbiddenKeys(raw, "finding");

  const rawRule = ownProp(raw, "id", "rule", "ruleId", "rule_id");
  let rule = null;
  let ruleValid = false;
  let ruleError = null;
  try {
    rule = validateWaiverRule(rawRule);
    ruleValid = true;
  } catch (err) {
    rule = typeof rawRule === "string" ? rawRule : null;
    ruleError = err instanceof Error ? err.message : safeToString(err);
  }

  const rawUrlValue = ownProp(raw, "url", "actualUrl") ?? fallbackUrl;
  let normalizedUrl = null;
  let urlError = null;
  try {
    normalizedUrl = canonicalizeRuntimeUrl(rawUrlValue, { canonicalOrigin, ephemeralPort });
  } catch (err) {
    urlError = err instanceof Error ? err.message : safeToString(err);
  }

  const rawImpact = ownProp(raw, "impact");
  const impact = typeof rawImpact === "string" ? rawImpact.trim().toLowerCase() : null;
  const { nodes, nodeCount } = normalizeFindingNodes(raw);

  return {
    rule,
    ruleValid,
    ...(ruleError ? { ruleError } : {}),
    impact,
    rawUrl: safeToString(rawUrlValue),
    normalizedUrl,
    ...(urlError ? { urlError } : {}),
    nodes,
    nodeCount,
  };
}

/**
 * Build a clean public summary object for an active waiver.
 * @param {ReturnType<typeof validateWaiverEntry>} w
 */
function formatPublicWaiver(w) {
  return {
    repository: w.repository,
    url: w.normalizedUrl,
    rawUrl: w.url,
    rule: w.rule,
    reason: w.reason,
    approver: w.approver,
    created: w.created,
    expires: w.expires,
  };
}

/**
 * Apply §4 waivers strictly against raw axe findings (`findings` and/or `perUrlResults`),
 * matching ONLY on `(repository, exact normalizedUrl, exact axe rule)`.
 * Records `rawFindings`, `appliedWaivers`, `remainingBlocking`, and `moderateMinor`.
 *
 * @param {{
 *   waivers?: unknown,
 *   baseExemptionsYaml?: string | null,
 *   findings?: unknown[] | null,
 *   perUrlResults?: unknown[] | null,
 *   repository: string,
 *   canonicalOrigin?: string | null,
 *   ephemeralPort?: number | string | null,
 *   now?: Date | string,
 *   changedFiles?: string[] | null,
 *   exemptChanged?: boolean
 * }} options
 */
export function applyWaivers({
  waivers = null,
  baseExemptionsYaml = undefined,
  findings = undefined,
  perUrlResults = undefined,
  repository,
  canonicalOrigin = undefined,
  ephemeralPort = undefined,
  now = new Date(),
  changedFiles = undefined,
  exemptChanged = undefined,
} = {}) {
  const validatedRepo = validateRepositorySlug(repository, "repository");
  const repoNormalized = validatedRepo.toLowerCase();
  const nowMs = resolveNowMs(now);

  validateOriginAndPortOptions({ canonicalOrigin, ephemeralPort });

  const waiverResolution = resolveValidatedWaivers({ waivers, baseExemptionsYaml, nowMs });

  const approvalStatus =
    changedFiles !== undefined || exemptChanged !== undefined
      ? assessExemptFileChange({ changedFiles, exemptChanged })
      : waiverResolution.approvalRequirement
        ? {
            exemptFileChanged: Boolean(waiverResolution.exemptFileChanged),
            requiresOwnerApproval: Boolean(waiverResolution.requiresOwnerApproval),
            approvalRequirement: waiverResolution.approvalRequirement,
          }
        : buildExemptApprovalStatus(false);

  // Prototype-safe lookup keyed strictly by normalized (repo, url, rule)
  const waiverIndexMap = new Map();
  for (let i = 0; i < waiverResolution.active.length; i += 1) {
    const w = waiverResolution.active[i];
    const key = `${w.repositoryNormalized}\0${w.normalizedUrl}\0${w.rule}`;
    if (!waiverIndexMap.has(key)) {
      waiverIndexMap.set(key, { index: i, waiver: w });
    }
  }

  const collected = collectRawFindings({ findings, perUrlResults, canonicalOrigin });
  const rawFindings = [];
  const appliedWaivers = [];
  const waivedFindings = [];
  const remainingBlocking = [];
  const moderateMinor = [];
  const usedWaiverIndices = new Set();

  for (const item of collected) {
    const finding = normalizeSingleFinding(item, ephemeralPort);
    const publicFinding = {
      rule: finding.rule,
      impact: finding.impact,
      rawUrl: finding.rawUrl,
      normalizedUrl: finding.normalizedUrl,
      nodes: finding.nodes,
      nodeCount: finding.nodeCount,
      ...(finding.ruleError ? { ruleError: finding.ruleError } : {}),
      ...(finding.urlError ? { urlError: finding.urlError } : {}),
    };
    rawFindings.push(publicFinding);

    const knownImpact = BLOCKING_IMPACTS.has(finding.impact) || ADVISORY_IMPACTS.has(finding.impact);
    if (finding.ruleValid && finding.normalizedUrl !== null && knownImpact) {
      const key = `${repoNormalized}\0${finding.normalizedUrl}\0${finding.rule}`;
      const matched = waiverIndexMap.get(key);
      if (matched) {
        usedWaiverIndices.add(matched.index);
        appliedWaivers.push({
          waiver: formatPublicWaiver(matched.waiver),
          finding: publicFinding,
        });
        waivedFindings.push(publicFinding);
        continue;
      }
    }

    if (
      finding.ruleValid &&
      finding.normalizedUrl !== null &&
      finding.impact !== null &&
      ADVISORY_IMPACTS.has(finding.impact)
    ) {
      moderateMinor.push({
        rule: finding.rule,
        url: finding.normalizedUrl,
        rawUrl: finding.rawUrl,
        impact: finding.impact,
        nodes: finding.nodes,
        nodeCount: finding.nodeCount,
      });
      continue;
    }

    // Blocking: critical, serious, unknown/missing impact, or malformed finding
    remainingBlocking.push({
      ...publicFinding,
      blockingReason:
        finding.urlError ||
        finding.ruleError ||
        (!finding.impact || !BLOCKING_IMPACTS.has(finding.impact)
          ? `unrecognized or missing impact '${finding.impact}'`
          : `${finding.impact} axe violation without active waiver`),
    });
  }

  const unusedWaivers = waiverResolution.active
    .filter((_w, idx) => !usedWaiverIndices.has(idx))
    .map(formatPublicWaiver);

  const waiverValidationOk = waiverResolution.ok;
  const passed = waiverValidationOk && remainingBlocking.length === 0;

  return {
    ok: passed,
    passed,
    waiverValidationOk,
    waiverErrors: waiverResolution.errors,
    rawFindings,
    rawCount: rawFindings.length,
    appliedWaivers,
    unusedWaivers,
    waivedFindings,
    remainingBlocking,
    blockingCount: remainingBlocking.length,
    moderateMinor,
    ...approvalStatus,
  };
}

export const LIGHTHOUSE_MIN_SCORE = 0.95;

/**
 * Extract raw numeric Lighthouse accessibility score (`0..1`) and any `runtimeError`
 * without coercing `null`, `undefined`, booleans, or strings.
 *
 * @param {Record<string, unknown>} entry
 * @param {number} index
 * @returns {{ score: number | null, runtimeError: string | null, error: string | null }}
 */
function extractLighthouseOutcome(entry, index) {
  const label = `lighthouseResults[${index}]`;
  let runtimeError = null;

  const rawRuntimeErr = Object.hasOwn(entry, "runtimeError") ? entry.runtimeError : undefined;
  let nestedRuntimeErr;
  if (isPlainObject(entry.lighthouse)) {
    assertNoForbiddenKeys(entry.lighthouse, `${label}.lighthouse`);
    if (Object.hasOwn(entry.lighthouse, "runtimeError")) {
      nestedRuntimeErr = entry.lighthouse.runtimeError;
    }
  }

  const rtErr = rawRuntimeErr ?? nestedRuntimeErr;
  if (rtErr !== undefined && rtErr !== null) {
    if (typeof rtErr === "string") {
      runtimeError = rtErr.trim() || "Lighthouse runtimeError";
    } else if (isPlainObject(rtErr)) {
      assertNoForbiddenKeys(rtErr, `${label}.runtimeError`);
      runtimeError =
        typeof rtErr.message === "string" && rtErr.message.trim()
          ? `${rtErr.code ? `${rtErr.code}: ` : ""}${rtErr.message.trim()}`
          : typeof rtErr.code === "string"
            ? rtErr.code
            : "Lighthouse runtimeError";
    } else {
      runtimeError = "Lighthouse runtimeError";
    }
    return { score: null, runtimeError, error: `Lighthouse runtimeError: ${runtimeError}` };
  }

  let candidate;
  if (Object.hasOwn(entry, "score") && entry.score !== undefined) {
    candidate = entry.score;
  } else if (Object.hasOwn(entry, "lighthouseScore") && entry.lighthouseScore !== undefined) {
    candidate = entry.lighthouseScore;
  } else if (typeof entry.lighthouse === "number") {
    candidate = entry.lighthouse;
  } else if (isPlainObject(entry.lighthouse) && Object.hasOwn(entry.lighthouse, "score") && entry.lighthouse.score !== undefined) {
    candidate = entry.lighthouse.score;
  } else if (
    isPlainObject(entry.lighthouse) &&
    isPlainObject(entry.lighthouse.categories)
  ) {
    assertNoForbiddenKeys(entry.lighthouse.categories, `${label}.lighthouse.categories`);
    if (isPlainObject(entry.lighthouse.categories.accessibility)) {
      assertNoForbiddenKeys(
        entry.lighthouse.categories.accessibility,
        `${label}.lighthouse.categories.accessibility`,
      );
      candidate = entry.lighthouse.categories.accessibility.score;
    }
  } else if (isPlainObject(entry.categories)) {
    assertNoForbiddenKeys(entry.categories, `${label}.categories`);
    if (isPlainObject(entry.categories.accessibility)) {
      assertNoForbiddenKeys(
        entry.categories.accessibility,
        `${label}.categories.accessibility`,
      );
      candidate = entry.categories.accessibility.score;
    }
  }

  if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate < 0 || candidate > 1) {
    return {
      score: null,
      runtimeError: null,
      error: `${label} has missing, null, or invalid Lighthouse accessibility score`,
    };
  }

  return { score: candidate, runtimeError: null, error: null };
}

/**
 * Evaluate raw Lighthouse accessibility scores independently against `0.95` on every URL.
 * Completely independent of §4 axe waivers: a failing Lighthouse score (< 0.95) or missing,
 * invalid, or errored report always blocks regardless of applied axe waivers (A11Y-4.4, A11Y-2.3).
 *
 * @param {unknown[]} entries
 * @param {{ canonicalOrigin?: string | null, ephemeralPort?: number | string | null }} [options]
 */
export function evaluateLighthouseIndependent(entries, options = {}) {
  const { canonicalOrigin = undefined, ephemeralPort = undefined } = options ?? {};
  validateOriginAndPortOptions({ canonicalOrigin, ephemeralPort });

  if (!Array.isArray(entries) || entries.length === 0) {
    const err = "lighthouse results must be a non-empty per-URL list";
    return {
      passed: false,
      threshold: LIGHTHOUSE_MIN_SCORE,
      results: [],
      failingUrls: [],
      errors: [err],
    };
  }

  const results = [];
  const failingUrls = [];
  const errors = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!isPlainObject(entry)) {
      const msg = `lighthouseResults[${i}] must be a plain object`;
      results.push({ url: null, rawUrl: "", score: null, passed: false, runtimeError: null, error: msg });
      failingUrls.push(null);
      errors.push(msg);
      continue;
    }
    assertNoForbiddenKeys(entry, `lighthouseResults[${i}]`);

    const rawUrlValue = ownProp(entry, "actualUrl", "url", "targetUrl", "requestedUrl");
    let normalizedUrl = null;
    let urlError = null;
    try {
      const entryOrigin = deriveEntryCanonicalOrigin(entry, canonicalOrigin);
      normalizedUrl = canonicalizeRuntimeUrl(rawUrlValue, { canonicalOrigin: entryOrigin, ephemeralPort });
    } catch (err) {
      urlError = err instanceof Error ? err.message : safeToString(err);
    }

    const outcome = extractLighthouseOutcome(entry, i);
    const scoreOk = outcome.error === null && outcome.score !== null && outcome.score >= LIGHTHOUSE_MIN_SCORE;
    const passed = urlError === null && scoreOk;

    let error = urlError ?? outcome.error;
    if (!error && outcome.score !== null && outcome.score < LIGHTHOUSE_MIN_SCORE) {
      error = `Lighthouse accessibility score ${outcome.score} < ${LIGHTHOUSE_MIN_SCORE} on ${normalizedUrl}`;
    }

    const row = {
      url: normalizedUrl,
      rawUrl: safeToString(rawUrlValue),
      score: outcome.score,
      passed,
      runtimeError: outcome.runtimeError,
      error,
    };
    results.push(row);

    if (!passed) {
      failingUrls.push(normalizedUrl ?? row.rawUrl);
      if (error) {
        errors.push(error);
      }
    }
  }

  return {
    passed: errors.length === 0 && results.every((r) => r.passed),
    threshold: LIGHTHOUSE_MIN_SCORE,
    results,
    failingUrls,
    errors,
  };
}

/**
 * Evaluate both §4 axe waivers (sourced from `origin/<base_ref>` tip when `repoDir` is given)
 * and independent per-URL Lighthouse `>= 0.95` thresholds, while surfacing `A11Y-4.1`
 * owner-approval flags when `.a11y-exempt.yml` changed in the PR diff.
 *
 * @param {{
 *   repoDir?: string,
 *   baseRef?: string,
 *   headRef?: string,
 *   changedFiles?: string[] | null,
 *   exemptChanged?: boolean,
 *   waivers?: unknown,
 *   baseExemptionsYaml?: string | null,
 *   perUrlResults?: unknown[] | null,
 *   findings?: unknown[] | null,
 *   lighthouseResults?: unknown[] | null,
 *   repository: string,
 *   canonicalOrigin?: string | null,
 *   ephemeralPort?: number | string | null,
 *   now?: Date | string
 * }} options
 */
export function evaluateAccessibilityWithWaivers({
  repoDir = undefined,
  baseRef = "main",
  headRef = undefined,
  changedFiles = undefined,
  exemptChanged = undefined,
  waivers = undefined,
  baseExemptionsYaml = undefined,
  perUrlResults = undefined,
  findings = undefined,
  lighthouseResults = undefined,
  repository,
  canonicalOrigin = undefined,
  ephemeralPort = undefined,
  now = new Date(),
} = {}) {
  let loadedWaivers = waivers;
  let baseMeta = null;

  if (loadedWaivers === undefined && baseExemptionsYaml === undefined && repoDir !== undefined) {
    const baseLoaded = loadBaseWaivers({
      repoDir,
      baseRef,
      headRef,
      changedFiles,
      exemptChanged,
      now,
    });
    loadedWaivers = baseLoaded;
    baseMeta = {
      exists: baseLoaded.exists,
      source: baseLoaded.source,
      ref: baseLoaded.ref,
      commitSha: baseLoaded.commitSha,
    };
  }

  const axeResult = applyWaivers({
    waivers: loadedWaivers,
    baseExemptionsYaml,
    findings,
    perUrlResults,
    repository,
    canonicalOrigin,
    ephemeralPort,
    now,
    changedFiles,
    exemptChanged,
  });

  const lighthouseInput = lighthouseResults !== undefined ? lighthouseResults : perUrlResults;
  const lighthouseResult = evaluateLighthouseIndependent(lighthouseInput, {
    canonicalOrigin,
    ephemeralPort,
  });

  const overallPassed = axeResult.passed && lighthouseResult.passed;

  return {
    ok: overallPassed,
    passed: overallPassed,
    axePassed: axeResult.passed,
    lighthousePassed: lighthouseResult.passed,
    waiverValidationOk: axeResult.waiverValidationOk,
    waiverErrors: axeResult.waiverErrors,
    rawFindings: axeResult.rawFindings,
    rawCount: axeResult.rawCount,
    appliedWaivers: axeResult.appliedWaivers,
    unusedWaivers: axeResult.unusedWaivers,
    waivedFindings: axeResult.waivedFindings,
    remainingBlocking: axeResult.remainingBlocking,
    blockingCount: axeResult.blockingCount,
    moderateMinor: axeResult.moderateMinor,
    lighthouse: lighthouseResult,
    exemptFileChanged: axeResult.exemptFileChanged,
    requiresOwnerApproval: axeResult.requiresOwnerApproval,
    approvalRequirement: axeResult.approvalRequirement,
    ...(baseMeta ? { baseSource: baseMeta } : {}),
  };
}
